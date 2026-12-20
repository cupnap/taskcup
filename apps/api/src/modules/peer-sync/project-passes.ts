import {withProjectEvents} from './project-events';
import {lockProjectDirection} from './project-direction';
import {wakeRecovery} from './project-detail-queue';
import {checkCutover,cutoverIssueIds,cutoverPending,recordForcedDisconnect} from './project-cutover';
import type {SourceProject} from './project-source';
import {requireProjectWriteback,writebackUnsupported} from './pair-support';
import {Inject,Injectable} from '@nestjs/common';
import type {Actor,ProjectSyncMapping,ProjectSyncPasses,ProjectSyncStatus} from '@taskcup/shared';
import {canonicalJson,projectSyncControl,supportsPeerPairs} from '@taskcup/shared';
import type {z} from 'zod';
import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {ApiError,wakeWorkOnCommit,type Transaction} from '../../core';
import {openPageCursor,sealPageCursor} from '../../core/pagination';
import {queueCredential} from '../../core/queued-actor';
import {Projects} from '../projects';
import {IssueAttachments} from '../issues';
import {appendAudit,auditActor,auditContext} from '../../core/audit';
import {readProjectReport} from './project-reports';
import {currentColumns,validateColumns} from './project-columns';
import {mappingTargets,previewProject,validateMapping} from './project-preview';
import {rememberExternal,savedChoices} from './project-people';
import type {SourceEnvironment} from './project-environment';
import {settleEnvironment} from './project-environment-continuity';
import {siteZone} from './project-environment-sprint-days';
import {fieldTargets,fieldKind} from './project-environment-fields';
import {fingerprint} from './field-merge';
import {classificationRights,ProjectClassification} from './project-classification';
import {writeEnvironment} from './project-environment-write';
import {ProjectSources,sourceProject} from './project-sources';
import {notFound,PeerSyncStore} from './sync-store';
import {pollingColumns,refreshStatus,roundByHand,type PollingRow} from './project-polling';
import {remoteInScope} from './remote-scope';
import {peerSyncWork} from './schedule';

export const projectPassWork='peer-sync.project-pass';
export const keyConflict=()=>new ApiError(409,'PROJECT_KEY_OCCUPIED','Project key already exists');
type PublicPass=NonNullable<ProjectSyncStatus['pass']>;
type Selection={actor:Actor;projectId:string;siteId:string};

@Injectable()
export class ProjectPasses {
  constructor(@Inject(ProjectSources) private readonly sources:ProjectSources,@Inject(Projects) private readonly projects:Projects,
    @Inject(PeerSyncStore) readonly store:PeerSyncStore,@Inject(ProjectClassification) private readonly classification:ProjectClassification,
    @Inject(IssueAttachments) private readonly files:IssueAttachments) {}

  async projectsPage({actor,projectId,siteId}:Selection,cursor?:string,local=false) {
    const db=this.store.db;
    const context=JSON.stringify(['project-sync',local,actor.id,projectId,siteId]);
    const [page]=cursor?await openPageCursor(db,context,cursor,1):[null];
    let items,next:string|null;
    if (local) {
      await this.store.site(db.pool,projectId,siteId);
      const scope=this.store.access.accessibleProjects(actor,'peer-sync.manage','read');
      const p=scope.values.length;
      // Lifetime writes include links and repeated scans. Count only committed pages of this snapshot.
      const {rows}=await db.pool.query<ProjectSyncPasses['items'][number]>(`SELECT pass.remote_project AS id,pass.source_key AS key,
          pass.source_name AS name,pass.state,pass.phase,
          CASE WHEN NOT pass.snapshot_completed THEN pass.snapshot_total END AS "snapshotTotal",
          CASE WHEN pass.phase='snapshot' THEN coalesce((SELECT sum(cardinality(p.members))::int
            FROM peer_project_snapshot_pages p WHERE p.site_id=pass.site_id
              AND p.page<(pass.checkpoint->>'snapshotPage')::int),0) ELSE 0 END AS scanned
        FROM peer_project_passes pass JOIN peer_sites s ON s.id=pass.site_id
        WHERE pass.source_site_id=$${p+1} AND ($${p+2}::text IS NULL OR pass.remote_project>$${p+2})
        AND s.project_id IN (SELECT id FROM (${scope.idsSql??scope.sql}) visible) ORDER BY pass.remote_project LIMIT 51`,
      [...scope.values,siteId,page]);
      items=rows.slice(0,50);
      next=rows.length>50?items[49]!.id:null;
    } else {
      const source=await this.sources.connect(actor,projectId,siteId,AbortSignal.timeout(30000));
      ({items,next}=await source.projects(page??null));
    }
    return {items,next:next===null?null:await sealPageCursor(db,context,[next])};
  }

  async preview(selection:Selection,id:string,choice?:Record<string,string>) {
    const {actor,projectId,siteId}=selection,db=this.store.db;
    const source=await this.sources.connect(actor,projectId,siteId,AbortSignal.timeout(300000));
    const project=await sourceProject(source,id);
    const {targets,occupied,fields,pass,stored,saved,rights,confirmedUnrestricted,reconnect}=await db.transaction(async tx=>{
      const {client}=tx,pass=await this.pass(client,selection,id);
      if (pass) await this.store.authorize(tx,actor,pass.projectId,pass.siteId);
      const detached=pass?undefined:await this.detached(client,siteId,id,source.resourceId);
      const reconnect=detached && await this.store.access.can(actor,'peer-sync.manage',{projectId:detached.projectId},client,'write');
      const local=pass?.projectId??projectId;
      const stored=pass?(await client.query<{mapping:ProjectSyncMapping}>('SELECT mapping FROM peer_project_passes WHERE site_id=$1',[pass.siteId])).rows[0]!.mapping:undefined;
      return {pass,stored,saved:pass&&await savedChoices(client,pass.siteId),reconnect,confirmedUnrestricted:pass?.confirmedUnrestricted??(reconnect && detached?.confirmedUnrestricted),
      rights:pass?await classificationRights(client,actor,this.store.access,local):undefined,
      fields:source.environment?await fieldTargets(client,this.store.access,actor,local,siteId,!!pass):undefined,
      targets:await mappingTargets(client,this.store.access,actor,local),
      occupied:!pass && !reconnect && Boolean((await client.query('SELECT FROM project_keys WHERE key=$1',[project.key])).rowCount),
      };
    });
    const {columns,missing}=await currentColumns(source,project,choice??stored?.columns);
    const preview=await previewProject(source,{...project,confirmedUnrestricted:confirmedUnrestricted||undefined,columns},targets,occupied,fields&&{choices:fields,kindFor:fieldKind},await this.files.uploadLimit(),saved);
    await db.transaction(async tx=>{
      await this.store.authorize(tx,actor,projectId,siteId);
      if (pass) await this.store.authorize(tx,actor,pass.projectId,pass.siteId);
    });
    if (reconnect) preview.reconnect=true;
    for (const column of preview.columns??[]) if (missing.has(column.id)) column.missing=true;
    if (rights) for (const group of ['types','statuses'] as const) {
      if (!rights[group]) for (const row of preview.options[group]) if (!row.suggested) row.requiresMapping=true;
    }
    if (stored) {
      preview.mappingRevision=fingerprint(canonicalJson(stored));
      for (const group of ['types','statuses','priorities','people'] as const) {
        const eligible=new Set(preview.targets[group].map(t=>t.id));
        for (const row of preview.options[group]) {
          const selected=stored[group][row.id];
          if (selected && eligible.has(selected)) {row.suggested=selected;delete row.requiresMapping;}
          else if (group==='people' && stored.externalPeople?.includes(row.id)) row.suggested=null;
        }
      }
      for (const field of preview.fields??[]) {
        const selected=stored.fields?.[field.id];
        if (selected && (selected==='skip' || field.compatible.includes(selected))) field.suggested=selected;
      }
    }
    return preview;
  }

  private async pass(client:PoolClient,{actor,projectId,siteId}:Selection,id:string,lock=false) {
    await this.store.site(client,projectId,siteId);
    const {rows:[row]}=await client.query<Omit<PublicPass,'problems'> & {siteId:string;confirmedUnrestricted:boolean;snapshotCompleted:boolean}>(`
      SELECT s.project_id AS "projectId",p.site_id AS "siteId",p.direction,p.phase,p.state,p.processed::int,p.confirmed_unrestricted AS "confirmedUnrestricted",
        p.snapshot_completed AS "snapshotCompleted"
      FROM peer_project_passes p JOIN peer_sites s ON s.id=p.site_id WHERE p.source_site_id=$1 AND p.remote_project=$2
      ${lock?'FOR UPDATE OF p':''}`,[siteId,id]);
    if (row && !await this.store.access.can(actor,'peer-sync.manage',{projectId:row.projectId},client,'read')) return;
    return row;
  }

  private async detached(client:Pick<PoolClient,'query'>,siteId:string,remoteProject:string,resourceId?:string,lock=false) {
    const {rows}=await client.query<{siteId:string;projectId:string;confirmedUnrestricted:boolean}>(`
      SELECT p.site_id AS "siteId",dest.project_id AS "projectId",p.confirmed_unrestricted AS "confirmedUnrestricted",
        p.snapshot_completed AS "snapshotCompleted"
      FROM peer_project_passes p JOIN peer_sites dest ON dest.id=p.site_id
      JOIN peer_sites source ON source.id=$1 AND source.provider=dest.provider
      WHERE p.source_site_id IS NULL AND p.remote_project=$2
        AND ((p.source_resource_id IS NULL AND dest.base_url=source.base_url) OR p.source_resource_id=$3)
      ORDER BY p.site_id LIMIT 2 ${lock?'FOR UPDATE OF p':''}`,[siteId,remoteProject,resourceId??null]);
    return rows.length===1 ? rows[0] : undefined;
  }

  async status(selection:Selection,id:string):Promise<ProjectSyncStatus> {
    return this.store.db.transaction(async ({client})=>{
      const row=await this.pass(client,selection,id);
      if (!row) return {pass:null};
      const {siteId,confirmedUnrestricted:_,snapshotCompleted:_snapshotCompleted,...pass}=row;
      const {rows:problems}=await client.query<{reason:string;count:number}>(`
        SELECT reason,count(*)::int AS count FROM (
          SELECT reason FROM peer_project_reports WHERE site_id=$1 UNION ALL SELECT
          CASE WHEN last_problem='incomplete-search' THEN 'incomplete-search'
            WHEN last_problem='PROJECT_MAPPING_REQUIRED' THEN 'unmapped' ELSE 'failed' END FROM peer_project_passes
          WHERE site_id=$1 AND (state='failed' OR last_problem='incomplete-search')) problems GROUP BY reason ORDER BY reason`,[siteId]);
      const {rows:[polling]}=await client.query<PollingRow>(`SELECT ${pollingColumns} FROM peer_project_passes p WHERE p.site_id=$1`,[siteId]);
      const {rows:[recovery]}=await client.query<{remaining:number}>(`SELECT count(DISTINCT binding_id)::int AS remaining
        FROM peer_project_recovery_pages WHERE site_id=$1 AND attempts<3 AND NOT refused AND NOT $2 GROUP BY site_id`,[siteId,pass.state==='disconnected']);
      const {rows:[pause]}=await client.query<{retry_at:Date}>(`SELECT retry_at FROM peer_project_source_cooldowns
        WHERE source_site_id=$1 AND retry_at>statement_timestamp() AND NOT $2`,[selection.siteId,pass.state==='disconnected']);
      return {pass:{...pass,problems,refresh:refreshStatus(polling!),...pause&&{sourceRetryAt:pause.retry_at.toISOString()},
        ...recovery&&{recoveryRemaining:recovery.remaining}}};
    });
  }

  async report(selection:Selection,id:string,cursor?:string) {
    return this.store.db.transaction(async tx=>{
      const {client}=tx,{actor,projectId}=selection;
      await this.store.access.requireProject(actor,'peer-sync.manage',projectId,client,undefined,'read');
      const pass=await this.pass(client,selection,id);
      if (!pass) throw notFound();
      return readProjectReport(this.store,client,actor,pass.siteId,cursor);
    });
  }

  async start(selection:Selection,id:string,mapping:ProjectSyncMapping,confirmUnrestricted=false,targetKey?:string,snapshotTotal?:number) {
    const {actor,projectId,siteId}=selection;
    const {existing,siteVersion,configVersion}=await this.store.db.transaction(async tx=>{
      const site=await this.store.authorize(tx,actor,projectId,siteId);
      return {existing:await this.status(selection,id),siteVersion:site.version,
        configVersion:(await this.store.configuration(tx.client,siteId))?.version};
    });
    if (existing.pass) return existing;
    const source=await this.sources.connect(actor,projectId,siteId,AbortSignal.timeout(30000));
    const project=await sourceProject(source,id);
    const found=await this.detached(this.store.db.pool,siteId,id,source.resourceId);
    const accessUnmarked=!found?.confirmedUnrestricted && Boolean(await source.accessUnmarked?.(project));
    if (!confirmUnrestricted && accessUnmarked)
      throw new ApiError(409,'PROJECT_ACCESS_CONFIRMATION_REQUIRED','Accept the transfer of everything the source credential can read');
    if (!confirmUnrestricted && !found?.confirmedUnrestricted && await source.requiresAccessConfirmation?.(project))
      throw new ApiError(409,'PROJECT_ACCESS_CONFIRMATION_REQUIRED','Confirm that no source issues have restricted access');
    const read=await source.environment?.({...project,columns:mapping.columns}),env=read && settleEnvironment(null,read,{choices:mapping.fields,zone:await siteZone(this.store.db.pool)});
    return this.store.db.transaction(async tx=>{
      const {client}=tx;
      const site=await this.store.authorize(tx,actor,projectId,siteId);
      const config=await this.store.configuration(client,siteId);
      if (!site.available || site.version!==siteVersion || config?.version!==configVersion || config?.authorization!=='configured') throw notFound();
      if (await this.pass(client,selection,id,true)) return this.status(selection,id);
      const detached=await this.detached(client,siteId,id,source.resourceId,true);
      if (!confirmUnrestricted && found?.confirmedUnrestricted && (!detached || detached.siteId!==found.siteId))
        throw new ApiError(409,'PROJECT_ACCESS_CONFIRMATION_REQUIRED','Recheck access on the source project');
      if (detached) {
        await this.store.authorize(tx,actor,detached.projectId,detached.siteId);
        if (confirmUnrestricted) {
          await client.query('UPDATE peer_project_passes SET confirmed_unrestricted=true WHERE site_id=$1',[detached.siteId]);
          await auditConfirmation(tx,actor,detached.projectId,detached.siteId,accessUnmarked);
        }
        await client.query(`UPDATE peer_project_passes SET source_site_id=$2,state='running',direction='inbound',
          ready_at=clock_timestamp(),lease=NULL,lease_until=NULL,failures=0,last_problem=NULL,actor_id=$3,credential=$4,polling=NULL,
          source_resource_id=coalesce(source_resource_id,$5),source_key=$6,source_name=$7
          WHERE site_id=$1`,[detached.siteId,siteId,actor.id,JSON.stringify(queueCredential(actor)),source.resourceId??null,project.key,project.name]);
        await client.query('UPDATE peer_sync_bindings SET sync_ready_at=NULL WHERE site_id=$1 AND sync_ready_at IS NOT NULL',[detached.siteId]);
        await wakeRecovery(client,siteId,true);
        wakeWorkOnCommit(client,projectPassWork);
        return this.status(selection,id);
      }
      const localKey=targetKey??project.key;
      if ((await client.query('SELECT FROM project_keys WHERE key=$1',[localKey])).rowCount) throw keyConflict();
      const options=await mappingTargets(client,this.store.access,actor,projectId);
      validateMapping(mapping,options);
      validateColumns(mapping.columns,env);
      if (mapping.fields) validateFields(mapping.fields,env,await fieldTargets(client,this.store.access,actor,projectId,siteId));
      const target=await this.projects.create(actor,{key:localKey,name:project.name,accessMode:'private',...env?.types?.length&&{management:'team'}},
        {reuseCatalogueTypes:true}).catch((error:unknown)=>{
          // Another project may have reserved the key since the lookup above.
          if (error instanceof ApiError && (error.getResponse() as {error:{code:string}}).error.code==='CONFLICT') throw keyConflict();
          throw error;
        });
      const destination=await mappingTargets(client,this.store.access,actor,target.id);
      // A source project may use its own copies of catalogue types.
      const resolved={...rememberExternal(mapping),types:{...mapping.types},statuses:{...mapping.statuses}};
      const initial=env && {...env};
      for (const [remote,selected] of Object.entries(mapping.types)) {
        const original=options.find(entry=>entry.kind==='types' && entry.id===selected);
        const name=original?.name;
        const exact=destination.find(entry=>entry.kind==='types' && entry.id===selected);
        const matches=exact?[exact]:destination.filter(entry=>entry.kind==='types' && (entry.name===name || original && 'nativeName' in original && 'nativeName' in entry && entry.nativeName===original.nativeName));
        if (!matches.length && original && initial?.types?.some(type=>type.id===remote)) {
          initial.types=initial.types.map(type=>type.id===remote?{...type,name:original.name,...'level' in original && {level:original.level}}:type);
          delete resolved.types[remote];
          continue;
        }
        if (matches.length!==1) throw new ApiError(409,'PROJECT_MAPPING_REQUIRED','Choose a type supported by the new project');
        resolved.types[remote]=matches[0]!.id;
      }
      for (const [remote,selected] of Object.entries(resolved.statuses)) {
        if (destination.some(t=>t.kind==='statuses' && t.id===selected)) continue;
        const chosen=options.find(t=>t.kind==='statuses' && t.id===selected);
        if (!chosen || !('category' in chosen) || !chosen.category || !initial?.statuses || !initial.partial && !initial.statuses.some(s=>s.id===remote))
          throw new ApiError(409,'PROJECT_MAPPING_REQUIRED','Choose a status supported by the new project');
        const category=chosen.category==='in_progress'?'in-progress':chosen.category;
        const status={id:remote,name:selected,category} as const;
        initial.statuses=initial.statuses.some(s=>s.id===remote)?initial.statuses.map(s=>s.id===remote?status:s):[...initial.statuses,status];
        delete resolved.statuses[remote];
      }
      const {rows:[dest]}=await client.query<{id:string}>(`INSERT INTO peer_sites(project_id,name,provider,base_url,oauth_peer_id)
        SELECT $2,name,provider,base_url,oauth_peer_id FROM peer_sites WHERE id=$1 RETURNING id`,[siteId,target.id]);
      await client.query(`INSERT INTO peer_sync_configurations(site_id,enabled,sync_comments,sync_attachments,statuses,authentication,authorization_state)
        SELECT $2,false,false,false,'[]',authentication,'required' FROM peer_sync_configurations WHERE site_id=$1`,[siteId,dest!.id]);
      const {rows:[attribution]}=await client.query<{id:string}>(`INSERT INTO users(name,email,active,service_account)
        VALUES('External author',$1,false,true) RETURNING id`,[randomUUID()+'@source.invalid']);
      await client.query(`INSERT INTO peer_project_passes(site_id,source_site_id,remote_project,source_key,source_name,
        actor_id,external_author_id,credential,mapping,source_resource_id,confirmed_unrestricted,snapshot_total,match_people) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true)`,[dest!.id,siteId,id,project.key,project.name,
        actor.id,attribution!.id,JSON.stringify(queueCredential(actor)),JSON.stringify(resolved),source.resourceId??null,confirmUnrestricted,snapshotTotal??null]);
      if (confirmUnrestricted) await auditConfirmation(tx,actor,target.id,dest!.id,accessUnmarked);
      if (env && initial) {
        const scope={siteId:dest!.id,sourceId:siteId,projectId:target.id,projectKey:project.key,externalAuthor:attribution!.id,direction:'inbound',mapping:resolved};
        await withProjectEvents(this.store.db,tx,scope,async transfer=>{
          await this.classification.resolve(transfer,actor,scope,initial);
          await client.query(`DELETE FROM peer_project_environment_refs WHERE site_id=$1 AND kind IN ('statuses','types')
            AND ($2::jsonb->kind) ? remote_id`,[scope.siteId,mapping]);
          await writeEnvironment(transfer,actor,scope,env,this.store);
        });
      }
      wakeWorkOnCommit(client,projectPassWork);
      return this.status(selection,id);
    });
  }

  async remap(selection:Selection,id:string,mapping:ProjectSyncMapping,revision:string) {
    const {actor,projectId,siteId}=selection,db=this.store.db;
    await db.transaction(async tx=>{
      await this.store.authorize(tx,actor,projectId,siteId);
      const pass=await this.pass(tx.client,selection,id);
      if (!pass) throw notFound();
      await this.store.authorize(tx,actor,pass.projectId,pass.siteId);
    });
    const source=await this.sources.connect(actor,projectId,siteId,AbortSignal.timeout(30000));
    const env=source.environment?await source.environment({...await sourceProject(source,id),columns:mapping.columns}):undefined;
    return db.transaction(async tx=>{
      const {client}=tx;
      await this.store.authorize(tx,actor,projectId,siteId);
      const pass=await this.pass(client,selection,id,true);
      if (!pass) throw notFound();
      await this.store.authorize(tx,actor,pass.projectId,pass.siteId);
      const {rows:[row]}=await client.query<{mapping:ProjectSyncMapping;environment:SourceEnvironment|null}>(
        'SELECT mapping,environment FROM peer_project_passes WHERE site_id=$1',[pass.siteId]);
      if (revision!==fingerprint(canonicalJson(row!.mapping))) throw new ApiError(409,'PEER_SYNC_STALE','Reload the current mapping');
      validateMapping(mapping,await mappingTargets(client,this.store.access,actor,pass.projectId));
      validateColumns(mapping.columns,env);
      if (mapping.fields) validateFields(mapping.fields,env,await fieldTargets(client,this.store.access,actor,pass.projectId,siteId,true));
      await client.query(`DELETE FROM peer_project_environment_refs WHERE site_id=$1 AND kind IN ('statuses','types')
        AND ($2::jsonb->kind->remote_id) IS DISTINCT FROM ($3::jsonb->kind->remote_id)`,[pass.siteId,row!.mapping,mapping]);
      await client.query('DELETE FROM peer_project_history_reads WHERE site_id=$1',[pass.siteId]);
      await client.query('DELETE FROM peer_project_snapshot_members WHERE site_id=$1',[pass.siteId]);
      await client.query(`UPDATE peer_project_passes SET mapping=$2,phase='snapshot',environment=NULL,
        checkpoint='{"page":null,"watermark":null}'||CASE WHEN checkpoint->>'details'='complete' THEN '{"details":"complete"}' ELSE '{}' END::jsonb,
        lease=NULL,lease_until=NULL,ready_at=clock_timestamp(),last_problem=NULL,failures=0,actor_id=$3,credential=$4,match_people=true,
        state=CASE WHEN state='failed' THEN 'running' ELSE state END WHERE site_id=$1`,
      [pass.siteId,rememberExternal(mapping,row!.mapping.externalPeople),actor.id,JSON.stringify(queueCredential(actor))]);
      wakeWorkOnCommit(client,projectPassWork);
      return this.status(selection,id);
    });
  }

  private async cutover(selection:Selection,id:string,force:boolean) {
    const {actor,projectId,siteId}=selection;
    const candidate=await this.store.db.transaction(async tx=>{
      const origin=await this.store.authorize(tx,actor,projectId,siteId);
      const pass=await this.pass(tx.client,selection,id);
      if (!pass) throw notFound();
      await this.store.authorize(tx,actor,pass.projectId,pass.siteId);
      if (force) await this.store.access.requireProject(actor,'project.update',pass.projectId,tx.client,undefined,'write');
      // Ordinary disconnect still verifies the issue inventory. During Retry-After
      // offer the existing pending-work confirmation without polling the source.
      const limited=await tx.client.query('SELECT FROM peer_project_source_cooldowns WHERE source_site_id=$1 AND retry_at>now()',[siteId]);
      if ((await cutoverPending(tx.client,[pass.siteId],force,force || Boolean(limited.rowCount))).bySite.size) return;
      // An interrupted first snapshot can still be cancelled.
      if (pass.state==='disconnected' || !pass.snapshotCompleted) return;
      const {rows:[project]}=await tx.client.query<SourceProject>(`SELECT remote_project AS id,source_key AS key,
        source_name AS name,confirmed_unrestricted AS "confirmedUnrestricted" FROM peer_project_passes WHERE site_id=$1`,[pass.siteId]);
      if (!project) throw notFound();
      const configuration=await this.store.configuration(tx.client,siteId);
      return {siteId:pass.siteId,sourceVersion:origin.version,configVersion:configuration?.version,project};
    });
    if (!candidate) return;
    const source=await this.sources.connect(actor,projectId,siteId,AbortSignal.timeout(60000));
    return {...candidate,ids:await cutoverIssueIds(this.store.db,candidate.siteId,source,candidate.project)};
  }

  // The source decides how Taskcup edits reach it; a source that writes on its own first proves its credential may write.
  private async writebackMode(selection:Selection,id:string) {
    const {actor,projectId,siteId}=selection;
    const project=await this.store.db.transaction(async tx=>{
      await this.store.authorize(tx,actor,projectId,siteId);
      const pass=await this.pass(tx.client,selection,id);
      if (!pass) throw notFound();
      await this.store.authorize(tx,actor,pass.projectId,pass.siteId);
      const {rows:[row]}=await tx.client.query<SourceProject & {provider:string}>(`SELECT p.remote_project AS id,p.source_key AS key,
        p.source_name AS name,p.confirmed_unrestricted AS "confirmedUnrestricted",s.provider
        FROM peer_project_passes p JOIN peer_sites s ON s.id=p.site_id WHERE p.site_id=$1`,[pass.siteId]);
      if (!row) throw notFound();
      requireProjectWriteback(row.provider);
      return row;
    });
    // Pair synchronization writes to Jira through its own configuration, which the transaction checks.
    if (supportsPeerPairs(project.provider)) return 'pairs';
    const source=await this.sources.connect(actor,projectId,siteId,AbortSignal.timeout(30000));
    const mode=source.capabilities.writeBack;
    if (!mode || mode==='source' && !source.writeBack) throw writebackUnsupported();
    if (mode==='source') await source.checkWriteAccess?.(project);
    return mode;
  }

  async control(selection:Selection,input:z.infer<typeof projectSyncControl>) {
    const force=input.operation==='force-disconnect';
    const disconnect=force || input.operation==='disconnect';
    const cutover=disconnect?await this.cutover(selection,input.remoteProject,force):undefined;
    const mode=input.operation==='enable-writeback'?await this.writebackMode(selection,input.remoteProject):undefined;
    return this.store.db.transaction(async tx=>{
      const {client}=tx,{actor,projectId,siteId}=selection;
      const origin=await this.store.authorize(tx,actor,projectId,siteId);
      const pass=await this.pass(client,selection,input.remoteProject,true);
      if (!pass) throw notFound();
      await this.store.authorize(tx,actor,pass.projectId,pass.siteId);
      const op=force?'disconnect':input.operation;
      if (force) await this.store.access.requireProject(actor,'project.update',pass.projectId,client,undefined,'write');
      const pending=disconnect?(await cutoverPending(client,[pass.siteId],force,force)).bySite.get(pass.siteId):undefined;
      if (disconnect && pass.state==='disconnected') return this.status(selection,input.remoteProject);
      if (pending) await recordForcedDisconnect(tx,actor,pass.projectId,pass.siteId,pending);
      if (pass.direction==='both' && ['disable-writeback','disconnect','pause'].includes(op) && !await lockProjectDirection(tx,pass.siteId))
        throw new ApiError(409,'PROJECT_WRITEBACK_IN_FLIGHT','A synchronization request is still in progress. Try again when it finishes.');
      if (disconnect && pass.snapshotCompleted && !pending) {
        const configuration=await this.store.configuration(client,siteId);
        if (!cutover || cutover.siteId!==pass.siteId || cutover.sourceVersion!==origin.version || cutover.configVersion!==configuration?.version)
          throw new ApiError(409,'PROJECT_CUTOVER_RETRY','The project changed during verification. Try disconnecting again.');
        await checkCutover(client,pass.siteId,cutover.ids);
      }
      if (disconnect && !force) {
        const skipped=(await cutoverPending(client,[pass.siteId],true,true)).bySite.get(pass.siteId);
        if (skipped) await recordForcedDisconnect(tx,actor,pass.projectId,pass.siteId,skipped);
      }
      if (op==='enable-writeback') await this.requireWriteback(tx,pass.siteId,pass.state,input.remoteProject,mode);
      const direction=op==='enable-writeback'?'both':op==='disable-writeback'||op==='disconnect'?'inbound':pass.direction;
      const state=op==='resume'?'running':op==='pause'?'paused':op==='disconnect'?'disconnected':pass.state;
      await client.query(`UPDATE peer_project_passes SET state=$2,direction=$3,lease=NULL,lease_until=NULL,ready_at=statement_timestamp(),
        failures=0,actor_id=$4,credential=$5,polling=CASE WHEN $6 THEN ${roundByHand} ELSE polling END,
        wrote_back=wrote_back OR $3='both' OR direction='both' WHERE site_id=$1`,
      [pass.siteId,state,direction,actor.id,JSON.stringify(queueCredential(actor)),op==='resume']);
      await client.query(`UPDATE peer_sync_bindings SET sync_ready_at=CASE WHEN $2 THEN statement_timestamp() END WHERE site_id=$1
        AND ($2 OR sync_ready_at IS NOT NULL)`,[pass.siteId,state==='running'&&direction==='both']);
      if (direction==='inbound' && pass.direction==='both')
        await client.query(`DELETE FROM peer_project_reports r USING peer_sync_bindings b
          WHERE r.site_id=$1 AND r.site_id=b.site_id AND r.remote_id=b.remote_id AND b.baseline?'held'
            AND (r.reason='held-edit' OR r.reason='conflict' AND NOT b.baseline?'guarded')`,[pass.siteId]);
      wakeWorkOnCommit(client,projectPassWork);
      wakeWorkOnCommit(client,peerSyncWork);
      return this.status(selection,input.remoteProject);
    });
  }

  private async requireWriteback(tx:Transaction,siteId:string,state:string,id:string,mode:'pairs'|'source'|undefined) {
    const {rows:[project]}=await tx.client.query<{key:string;provider:string}>(`SELECT p.source_key AS key,s.provider FROM peer_project_passes p
      JOIN peer_sites s ON s.id=p.site_id WHERE p.site_id=$1`,[siteId]);
    if (project) requireProjectWriteback(project.provider);
    if (mode==='source') {
      if (state!=='running') throw new ApiError(409,'PROJECT_WRITEBACK_PAUSED','Resume the transfer before allowing writes to the source');
      return;
    }
    const config=await this.store.configuration(tx.client,siteId);
    if (!config || !remoteInScope(config,{project:{id,key:project?.key}}) || state!=='running' || !config.enabled || config.authorization!=='configured' || !config.actorId)
      throw new ApiError(409,'PROJECT_WRITEBACK_SETUP','Configure pair synchronization and a service account in the destination project first');
  }
}


// A field the catalogue had no requests for is checked against its kind when an issue brings it.
function validateFields(mapping:Record<string,string>,env:SourceEnvironment|undefined,choices:Awaited<ReturnType<typeof fieldTargets>>) {
  const sources=new Map(env?.fields?.map(f=>[f.id,f]));
  const targets=new Map(choices.targets.map(t=>[t.id,t.kind]));
  const used=new Set<string>();
  for (const [id,selected] of Object.entries(mapping)) {
    const field=sources.get(id);
    if (!field && !env?.partial) throw new ApiError(400,'INVALID_INPUT','Reload the current source fields');
    if (selected==='skip') continue;
    if (field?.readable===false || used.has(selected) || !targets.has(selected) ||
        field && targets.get(selected)!==fieldKind(field) && choices.existing[id]!==selected)
      throw new ApiError(400,'INVALID_INPUT','Choose a distinct compatible field');
    used.add(selected);
  }
}

function auditConfirmation(tx:Transaction,actor:Actor,projectId:string,siteId:string,accessUnmarked:boolean) {
  return appendAudit(tx.client,null,{...auditActor(actor),action:'peer-sync.manage',projectId,objectId:siteId,
    objectName:accessUnmarked?'Accepted transfer of everything the source credential can read':'Confirmed source project has no restricted issues',
    ip:auditContext.getStore()?.ip??null,userAgent:auditContext.getStore()?.userAgent??'other',
    details:auditContext.getStore()?.details??{method:'POST',route:'project-sync/start'}});
}
