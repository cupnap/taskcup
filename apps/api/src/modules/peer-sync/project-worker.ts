import {withProjectEvents,type ProjectWrite} from './project-events';
import {advanceIssueRetries,retryMissingSnapshotMembers} from './project-issue-retries';
import {readQueuedIssue} from './project-issue-reading';
import {canonicalJson} from '@taskcup/shared';
import {projectCheckpoint,saveSnapshotPage,snapshotMembers,snapshotStart,type ProjectScanCheckpoint,type UnsettledChanges} from './project-snapshot';
import {repairInheritedLevels} from './project-level-repair';
import {releaseProjectIssue} from './project-release';
import {unverifiedRestrictions} from './project-visibility';
import {auditProjectComments} from './project-audience';
import {holdFields,settleCatalogue,unsettledChanges} from './project-change-pages';
import {ProjectItemChanges} from './project-item-changes';
import {callMeter,nextRoundWaits} from './project-polling';
import {writeRecords} from './project-records';
import {rejectedRecord,reportProblems,unknownValueProblems} from './project-reports';
import {Inject,Injectable,Logger} from '@nestjs/common';
import type {Actor} from '@taskcup/shared';
import {ApiError} from '../../core';
import type {QueuedCredential} from '../../core/queued-actor';
import {ConfigurationChanged,projectWorkerActor} from './project-worker-actor';
import {refreshStaleStatistics} from '../../core/table-statistics';
import {TransferWorker} from '../../core/transfer-worker';
import type {SourceEnvironment} from './project-environment';
import {brought,told,withDefinitions,withKnownParts,withMissing} from './project-environment-definitions';
import {changesUnchangedIssues,settleEnvironment} from './project-environment-continuity';
import {siteZone} from './project-environment-sprint-days';
import {advanceProjectHistory,stageProjectHistory} from './project-history';
import {releaseHeldValues} from './project-environment-held-values';
import {writeEnvironment,writeHeldFields,type EnvironmentDestination} from './project-environment-write';
import {ProjectClassification} from './project-classification';
import {ProjectBatch,type ProjectDestination} from './project-batch';
import {attachmentReferences,refreshProjectDocument} from './project-media';
import {wakeDueWriteback} from './project-direction';
import {beginRecovery,planRecovery} from './project-recovery-plan';
import {ProjectRelations} from './project-relations';
import {beginRecoveryWindow,endRecoveryWindow} from './project-detail-queue';
import {ProjectDetails} from './project-details';
import {ProjectWriteback,writesThroughSource} from './project-writeback';
import {projectPassWork} from './project-passes';
import {dailyLimit,SourceFailure,type SourceIssuePage,type ProjectSource,type SourceRenderContext,type SourceProject} from './project-source';
import {ProjectSources} from './project-sources';
import {withdrawnSprintFields} from './project-environment-sprint-withdrawal';
import {awaitedFields,noteFieldAnswers,settleUnlistedFields} from './project-environment-fields-unlisted';
import {collectUnknownValues} from './providers/source-http';
import {observePause,pauseLeft} from './providers/source-pause';

type Work=ProjectDestination & {targetKey:string;environment:SourceEnvironment|null;sourceId:string;sourceProjectId:string;project:SourceProject;actorId:string;credential:QueuedCredential;
  phase:'snapshot'|'changes';checkpoint:ProjectScanCheckpoint;lease:string;sourceVersion:number;configVersion:number;fullDue:boolean;audienceDue:boolean;processed:string;failures:number};
const logger=new Logger('ProjectSyncWorker');
const runnable="state='running' AND ready_at<=statement_timestamp() AND (lease_until IS NULL OR lease_until<=statement_timestamp())";

@Injectable()
export class ProjectWorker extends TransferWorker {
  constructor(@Inject(ProjectItemChanges) private readonly itemChanges:ProjectItemChanges,@Inject(ProjectSources) private readonly sources:ProjectSources,@Inject(ProjectBatch) private readonly batch:ProjectBatch,
    @Inject(ProjectClassification) private readonly classification:ProjectClassification,@Inject(ProjectDetails) private readonly details:ProjectDetails,@Inject(ProjectRelations) private readonly relations:ProjectRelations,
    @Inject(ProjectWriteback) private readonly writeback:ProjectWriteback) {
    super({busyMs:0,idleMs:150,maxIdleMs:2000,retryMs:1000,wakeOn:{db:sources.store.db,queue:projectPassWork}});
  }

  private async claim() {
    const {rows:[job]}=await this.sources.store.db.pool.query<Work>(`WITH turn AS (
      SELECT site_id FROM peer_project_passes p WHERE ${runnable}
      AND NOT EXISTS(SELECT FROM peer_project_source_cooldowns l WHERE l.source_site_id=p.source_site_id AND l.retry_at>statement_timestamp())
      AND NOT EXISTS(SELECT FROM peer_project_links e WHERE e.site_id=p.site_id AND e.ready) ORDER BY ready_at,site_id LIMIT 1 FOR UPDATE SKIP LOCKED)
      UPDATE peer_project_passes p SET lease=gen_random_uuid(),lease_until=clock_timestamp()+interval '90 seconds',
        failures=CASE WHEN last_problem='${dailyLimit}' THEN 0 ELSE failures END,last_problem=nullif(last_problem,'${dailyLimit}')
      FROM turn,peer_sites s JOIN projects target ON target.id=s.project_id,peer_sites origin,peer_sync_configurations c
      WHERE p.site_id=turn.site_id AND s.id=p.site_id AND origin.id=p.source_site_id AND c.site_id=origin.id
      RETURNING p.site_id AS "siteId",p.source_site_id AS "sourceId",p.phase,p.environment,p.mapping,p.credential,p.actor_id AS "actorId",
        p.external_author_id AS "externalAuthor",p.match_people AS "matchPeople",p.direction,p.checkpoint,p.lease,p.processed,p.failures,p.source_key AS "projectKey",target.key AS "targetKey",
        p.next_audience_at<=statement_timestamp() AS "audienceDue",p.next_snapshot_at<=statement_timestamp() AS "fullDue",s.project_id AS "projectId",origin.project_id AS "sourceProjectId",
        CASE WHEN origin.provider NOT LIKE 'jira-%' THEN jsonb_build_object('source',origin.id,'provider',origin.provider,
          'generation',coalesce((SELECT generation FROM peer_project_recovery_limits WHERE source_site_id=origin.id),0),
          'betweenPolls',coalesce(p.recovery_until>statement_timestamp(),false)) END AS recovery,
        origin.version AS "sourceVersion",c.version AS "configVersion",
        jsonb_build_object('id',p.remote_project,'key',p.source_key,'name',p.source_name,'confirmedUnrestricted',p.confirmed_unrestricted,
          'columns',p.mapping->'columns') AS project`);
    return job;
  }

  private async readingContext(job:Work,env:SourceEnvironment) {
    const awaited=await awaitedFields(this.sources.store.db,job,env);
    return {environment:awaited.fields.length?{...env,fields:[...env.fields??[],...awaited.fields]}:env,missing:awaited.unsettled};
  }

  private commit(job:Work,apply:(tx:ProjectWrite,actor:Actor)=>Promise<void>) {
    return this.sources.store.db.transaction(async tx=>{
      // Source deletion and pass control lock the origin before its passes.
      const active=await tx.client.query(`SELECT FROM peer_sites origin JOIN peer_project_passes p ON p.source_site_id=origin.id
        WHERE origin.id=$3 AND p.site_id=$1 AND p.state='running' AND p.lease=$2 FOR SHARE OF origin FOR UPDATE OF p`,
        [job.siteId,job.lease,job.sourceId]);
      if (!active.rowCount) return;
      const actor=await projectWorkerActor(this.sources.store,tx,job);
      await withProjectEvents(this.sources.store.db,tx,job,transfer=>apply(transfer,actor));
    });
  }

  protected async transferBatch() {
    if (await repairInheritedLevels(this.sources.store.db)) return true;
    const job=await this.claim();
    if (!job) return false;
    await collectUnknownValues(()=>observePause(()=>this.turn(job),ms=>this.pause(job,ms)),values=>this.sources.store.db.transaction(tx=>reportProblems(tx,job.siteId,unknownValueProblems(values))));
    return true;
  }

  // The projects of a connection share its limit, so all of them wait.
  private pause(job:Work,ms:number) {
    return this.sources.store.db.pool.query(`UPDATE peer_project_passes SET ready_at=greatest(ready_at,clock_timestamp()+$2*interval '1 millisecond')
      WHERE source_site_id=$1 AND state='running'`,[job.sourceId,ms]);
  }

  private async turn(job:Work) {
    let count:ReturnType<typeof callMeter>|undefined;
    try {
      const actor=await this.sources.store.db.transaction(tx=>projectWorkerActor(this.sources.store,tx,job));
      const source=await this.sources.connect(actor,job.sourceProjectId,job.sourceId,AbortSignal.any([this.transferSignal,AbortSignal.timeout(60000)]));
      const db=this.sources.store.db;
      count=callMeter(job.siteId,source.dailyCalls);
      if (source.capabilities.writeBack) job.writeback={mode:source.capabilities.writeBack,fields:source.capabilities.writableFields??[]};
      const known=job.environment?await this.readingContext(job,job.environment):undefined;
      const context={cardPath:'/api/projects/'+job.projectId+'/imported-issue-cards/'+job.siteId+'/',environment:known?.environment,projectKey:job.projectKey,repeated:job.failures>0,
        targetKey:job.targetKey,attachmentReferences:attachmentReferences(db,job.siteId),people:new Map(Object.entries(job.mapping.people))};
      if (await releaseProjectIssue(db,this.itemChanges,this.batch,job,source,context,apply=>this.commit(job,apply))) return true;
      const writes=writesThroughSource(job,source);
      const rest=async()=>{if (writes) await wakeDueWriteback(db,job.siteId);return true;};
      if (await this.writeback.advance(job,source,context,apply=>this.commit(job,apply))) return true;
      if (job.audienceDue) {
        const audit=await auditProjectComments(db,this.itemChanges,job,source,context);
        await this.commit(job,async(tx,current)=>{
          await audit.apply(tx,current);
          await tx.client.query('UPDATE peer_project_passes SET ready_at=clock_timestamp(),lease=NULL,lease_until=NULL WHERE site_id=$1',[job.siteId]);
        });
        return true;
      }
      if (job.checkpoint.unsettled) {
        await this.settleChanges(job,source,context,job.checkpoint.unsettled,known?.missing);
        return await rest();
      }
      if (await advanceProjectHistory(this.sources.store,job,source,apply=>this.commit(job,apply))) return await rest();
      if (await this.details.advance(job,source,context,(apply)=>this.commit(job,apply))) return true;
      if (await refreshProjectDocument(db,this.batch,job,source,context,apply=>this.commit(job,apply))) return true;
      if (await this.confirmMissing(job,source,context)) return true;
      if (job.phase==='changes' && await advanceIssueRetries(this.sources.store,this.batch,job,source,context,apply=>this.commit(job,apply))) return true;
      if (await this.resumeChildren(job,source,context)) return true;
      if (job.recovery?.betweenPolls && job.phase==='changes' && !job.checkpoint.page && !job.fullDue) {
        if (await this.details.advance(job,source,context,apply=>this.commit(job,apply),true)) return true;
        await this.commit(job,tx=>endRecoveryWindow(tx,job.siteId));
        return await rest();
      }
      const recovery=await planRecovery(db,job);
      if (recovery) {
        await this.commit(job,tx=>beginRecovery(tx,job.siteId,recovery));
        return true;
      }
      const oldSnapshot=job.phase==='snapshot' && job.checkpoint.page!==null && job.checkpoint.snapshotPage===undefined;
      const upgraded=!job.environment && source.environment && (job.phase==='changes' || job.checkpoint.page!==null);
      if (source.dailyCalls && job.phase==='changes' && !job.checkpoint.page && !upgraded) {
        const waits=await nextRoundWaits(db,job,source.dailyCalls);
        await count(db.pool,'limit');
        if (waits) return await rest();
      }
      if (oldSnapshot || upgraded || job.phase==='changes' && !job.checkpoint.page && (job.fullDue || Array.isArray(job.checkpoint.details) || source.capabilities.changes==='rescan')) {
        await this.commit(job,async tx=>{
          if (oldSnapshot) await tx.client.query('DELETE FROM peer_project_snapshot_members WHERE site_id=$1',[job.siteId]);
          await tx.client.query("UPDATE peer_project_passes SET phase='snapshot',checkpoint=$2,lease=NULL,lease_until=NULL WHERE site_id=$1",
            [job.siteId,snapshotStart(job.checkpoint)]);
        });
        return true;
      }
      const refresh=!job.environment || !job.checkpoint.page && (job.phase==='changes' || Number(job.processed)>0);
      // Issues that bring their definitions are read first, with the stored catalogue.
      const pagesFirst=Boolean(source.capabilities.issueDefinitions && job.environment);
      let env=refresh && job.phase==='snapshot' && !pagesFirst?await this.readCatalogue(job,source):undefined;
      let listed=Boolean(env);
      if (env && source.capabilities.issueDefinitions) {
        const first=env;
        await this.commit(job,async(tx,current)=>{
          await this.saveEnvironment(tx,current,job,first);
          await tx.client.query('UPDATE peer_project_passes SET ready_at=clock_timestamp(),lease=NULL,lease_until=NULL WHERE site_id=$1',[job.siteId]);
        });
        return true;
      }
      if (env) context.environment=(await this.readingContext(job,env)).environment;
      const readPage=async()=>{
        const read=job.phase==='snapshot'?await source.issues(job.project,job.checkpoint,context):await source.changes(job.project,job.checkpoint,context);
        return {...read,definitions:told(context.environment,read.definitions)};
      };
      let page=await readPage();
      const unsettled=job.phase==='changes'?unsettledChanges(source,job.checkpoint,page,refresh):undefined;
      if (unsettled) {
        if (page.next!==null && page.next===job.checkpoint.page) throw new SourceFailure('invalid-cursor');
        const goesOn=!pauseLeft(),stored={...job,environment:job.environment && withDefinitions(job.environment,brought(job.environment,page.definitions))};
        await this.commit(job,async(tx,current)=>{
          if (stored.environment && stored.environment!==job.environment) await this.saveEnvironment(tx,current,{...job,sameList:true},stored.environment);
          await this.savePage(tx,current,stored,source,page,unsettled,goesOn);
          await count!(tx.client,'scans');
        });
        if (goesOn) await this.settleChanges({...stored,checkpoint:projectCheckpoint(undefined,page,job.checkpoint.details,unsettled)},source,context,unsettled,known?.missing);
        return await rest();
      }
      if (refresh && (job.phase==='changes' || pagesFirst)) {
        // Only a reading of the whole list tells whether a field missing from the previous one is back.
        const refreshed=job.phase==='changes' && !page.items.length && Boolean(job.environment) && !known?.missing && Boolean(source.refreshEnvironmentOnEmptyDelta);
        env=await this.readCatalogue(job,source,refreshed);
        listed=Boolean(env) && !refreshed;
        if (!pagesFirst && page.items.length && env && canonicalJson(env)!==canonicalJson(job.environment)) {
          context.environment=(await this.readingContext(job,env)).environment;
          page=await readPage();
        }
      }
      const catalogue=env,stored=env??job.environment,learned=stored && (pagesFirst && env?withMissing:withDefinitions)(stored,brought(stored,page.definitions));
      if (learned && learned!==stored) env=learned;
      if (env && changesUnchangedIssues(job.environment,env)) page={...page,snapshotDue:true};
      if (page.next!==null && page.next===job.checkpoint.page) throw new SourceFailure('invalid-cursor');
      const audit=job.phase==='changes' && page.items.length?await auditProjectComments(db,this.itemChanges,job,source,context,page.items.map(i=>i.id)):null;
      await this.commit(job,async (tx,current)=>{
        if (audit) await audit.apply(tx,current);
        // The values this very reading brought speak before the list does.
        await noteFieldAnswers(tx,job,page.items.flatMap(issue=>issue.availability==='available'?[{issue}]:[]));
        if (env && canonicalJson(env)!==canonicalJson(job.environment))
          await this.saveEnvironment(tx,current,{...job,...!catalogue&&{sameList:true}},env);
        else if (env && listed) await settleUnlistedFields(tx,job,env);
        await this.savePage(tx,current,env?{...job,environment:env}:job,source,page);
        await count!(tx.client,'scans');
      });
      await rest();
      if (job.phase==='snapshot' && page.next===null && Number(job.processed)+page.items.length>=1000)
        await refreshStaleStatistics(this.sources.store.db.pool,['issues','peer_sync_bindings','peer_project_issue_versions','issue_comments','worklog_entries',
          'customfield_values','issue_history','peer_project_history_origins','peer_project_environment_values','peer_project_rank_positions','release_issue_versions','issue_components']);
    } catch (error) {
      await this.failure(job,error);
    } finally {
      await count?.(this.sources.store.db.pool,'others');
    }
  }

  // A source whose issues bring their definitions may have no requests left for a new catalogue: the stored one stays.
  private async readCatalogue(job:Work,source:ProjectSource,refreshed=false) {
    const {db}=this.sources.store;
    const settled=async(read:SourceEnvironment)=>settleEnvironment(job.environment,read,
      {choices:job.mapping.fields,zone:await siteZone(db.pool),withdrawn:await withdrawnSprintFields(db,job)});
    if (refreshed) {
      const current=await source.refreshEnvironmentOnEmptyDelta!(job.project,job.environment!);
      return current && settled(current);
    }
    try {
      const read=await source.environment?.(job.project);
      return read && await settled(withKnownParts(job.environment,read));
    } catch (error) {
      if (!source.capabilities.issueDefinitions || !job.environment || !(error instanceof SourceFailure) || error.reason!=='retry') throw error;
    }
  }

  private async saveEnvironment(tx:ProjectWrite,actor:Actor,job:Work & Pick<EnvironmentDestination,'sameList'>,env:SourceEnvironment) {
    await this.classification.resolve(tx,actor,job,env);
    await writeEnvironment(tx,actor,job,env,this.sources.store);
  }

  // The catalogue comes first: a value the page brought may be new in it.
  private async settleChanges(job:Work,source:ProjectSource,context:SourceRenderContext,unsettled:UnsettledChanges,missing=false) {
    if (unsettled.since!==undefined) {
      const goesOn=await settleCatalogue({...job,missing},source,unsettled,apply=>this.commit(job,apply),{
        read:refreshed=>this.readCatalogue(job,source,refreshed),
        answers:(tx,rows)=>noteFieldAnswers(tx,job,rows),
        catalogue:(tx,actor,env)=>this.saveEnvironment(tx,actor,job,env),
        unchanged:(tx,env)=>settleUnlistedFields(tx,job,env),
        fields:async(tx,actor,rows)=>{
          await writeRecords(tx,rows,async group=>{
            await releaseHeldValues(tx,job.siteId,group);
            await writeHeldFields(tx,actor,job,group,this.sources.store);
            return group.length;
          },({issue},error)=>reportProblems(tx,job.siteId,[rejectedRecord(issue.id,error)]));
        },
      });
      if (!goesOn) return;
    }
    const audit=unsettled.issues.length?await auditProjectComments(this.sources.store.db,this.itemChanges,job,source,context,unsettled.issues):undefined;
    await this.commit(job,async(tx,actor)=>{
      await audit?.apply(tx,actor);
      await this.savePage(tx,actor,job,source,{items:[],next:job.checkpoint.page,watermark:job.checkpoint.watermark});
    });
  }

  private async confirmMissing(job:Work,source:ProjectSource,context:SourceRenderContext) {
    const {rows:[row]}=await this.sources.store.db.pool.query<{id:string;key:string;binding:string}>(`SELECT b.remote_id AS id,b.remote_key AS key,b.id AS binding
      FROM peer_project_missing_issues m JOIN peer_sync_bindings b ON b.id=m.binding_id WHERE m.site_id=$1 ORDER BY b.id LIMIT 1`,[job.siteId]);
    if (!row) return false;
    const issue=await readQueuedIssue(source,job.project,row,context);
    await this.commit(job,async(tx,actor)=>{
      if (issue) await writeRecords(tx,[issue],items=>this.batch.write(tx,actor,job,items),
        (_issue,error)=>reportProblems(tx,job.siteId,[rejectedRecord(row.id,error)]));
      else await reportProblems(tx,job.siteId,[{id:row.id,reason:'unconfirmed-absence'}]);
      await tx.client.query('DELETE FROM peer_project_missing_issues WHERE binding_id=$1',[row.binding]);
      await tx.client.query('UPDATE peer_project_passes SET lease=NULL,lease_until=NULL,ready_at=clock_timestamp() WHERE site_id=$1',[job.siteId]);
    });
    return true;
  }

  private async resumeChildren(job:Work,source:ProjectSource,context:SourceRenderContext) {
    if (!source.readIssue && (job.phase!=='changes' || job.checkpoint.page)) return false;
    const db=this.sources.store.db;
    const waiting=await db.transaction(tx=>this.relations.readyChildren(tx,job,source.readIssue?1:50));
    const child=waiting[0];
    if (!child) return false;
    if (!source.readIssue) {
      // Sources without per-issue lookup must rediscover the child in a fresh visible snapshot.
      await this.commit(job,async tx=>{
        await tx.client.query('UPDATE peer_project_waiting_children SET ready=false WHERE site_id=$1 AND remote_id=ANY($2)',[job.siteId,waiting.map(w=>w.id)]);
        await tx.client.query(`UPDATE peer_project_passes SET phase='snapshot',checkpoint=$2,ready_at=clock_timestamp(),lease=NULL,lease_until=NULL
          WHERE site_id=$1`,[job.siteId,snapshotStart(job.checkpoint)]);
      });
      return true;
    }
    const issue=await readQueuedIssue(source,job.project,child,context);
    await this.commit(job,async (tx,actor)=>{
      const reject=async(problem:{id:string;reason:string;warnings?:string[]})=>{
        await reportProblems(tx,job.siteId,[problem]);
        await tx.client.query('UPDATE peer_project_waiting_children SET ready=false WHERE site_id=$1 AND remote_id=$2',[job.siteId,child.id]);
      };
      if (!issue) await reject(rejectedRecord(child.id,new SourceFailure('invalid-response')));
      const count=issue?await writeRecords(tx,[issue],items=>this.batch.write(tx,actor,job,items),
        (_issue,error)=>reject(rejectedRecord(child.id,error))):0;
      if (source.history && issue) await stageProjectHistory(tx,job,[issue]);
      await tx.client.query(`UPDATE peer_project_passes SET processed=processed+$2,ready_at=clock_timestamp(),lease=NULL,lease_until=NULL
        WHERE site_id=$1`,[job.siteId,count]);
    });
    return true;
  }

  private savePage(tx:ProjectWrite,actor:Actor,job:Work,source:ProjectSource,page:SourceIssuePage,unsettled?:UnsettledChanges,
    goesOn=false) {
    return this.apply(tx,actor,job,page,source.capabilities.changes==='rescan',Boolean(source.history),writesThroughSource(job,source),Boolean(source.readIssue),unsettled,goesOn);
  }

  private async apply(tx:ProjectWrite,actor:Actor,job:Work,page:SourceIssuePage,rescan:boolean,history:boolean,writesBack:boolean,readable:boolean,
    unsettled:UnsettledChanges|undefined,goesOn:boolean) {
    const {details}=job.checkpoint;
    const recoverDetails=job.phase==='snapshot' && typeof details==='object'?details:undefined;
    const issues=await holdFields(tx.client,unsettled,held=>writeRecords(tx,page.items,async group=>{
      const target:EnvironmentDestination={...job,recoverDetails,...held && {heldFields:[]}},count=await this.batch.write(tx,actor,target,group);
      held?.push(...target.heldFields!);
      return count;
    },(row,error)=>reportProblems(tx,job.siteId,[rejectedRecord(row.id,error)])));
    await reportProblems(tx,job.siteId,page.problems??[]);
    const links=await this.relations.materialize(tx,actor,job);
    tx.recordChanges(links);
    const changed=issues+links;
    if (history) await stageProjectHistory(tx,job,page.items,(job.phase==='changes' || rescan) && page.next===null);
    const completed=job.phase==='snapshot' && page.next===null;
    const snapshotPage=job.phase==='snapshot'?(job.checkpoint.snapshotPage??0):undefined;
    if (snapshotPage!==undefined) {
      await saveSnapshotPage(tx,job.siteId,snapshotPage,page.items,completed);
      if (completed) {
        await retryMissingSnapshotMembers(tx,job.siteId);
        // A complete snapshot shows which waiting parents are outside the project: their children are read again and placed without them.
        if (readable) await tx.client.query(`WITH members AS MATERIALIZED (${snapshotMembers})
          UPDATE peer_project_waiting_children w SET ready=true WHERE w.site_id=$1 AND NOT w.ready
            AND NOT EXISTS(SELECT FROM members m WHERE m.remote_id=w.parent_id)`,[job.siteId]);
        let after='';
        for (;;) {
          const previous=await unverifiedRestrictions(tx,job,after);
          if (!previous.length) break;
          await tx.client.query(`INSERT INTO peer_project_missing_issues(site_id,binding_id)
            SELECT $1,unnest($2::uuid[]) ON CONFLICT DO NOTHING`,[job.siteId,previous.map(r=>r.binding)]);
          if (previous.length<500) break;
          after=previous[previous.length-1]!.id;
        }
        await tx.client.query(`WITH members AS MATERIALIZED (${snapshotMembers})
          INSERT INTO peer_project_missing_issues(site_id,binding_id)
          SELECT b.site_id,b.id FROM peer_sync_bindings b WHERE b.site_id=$1 AND b.remote_id IS NOT NULL
            AND b.state<>'remote-unavailable' AND NOT EXISTS(SELECT FROM members m WHERE m.remote_id=b.remote_id)
          ON CONFLICT DO NOTHING`,[job.siteId]);
      }
    }
    const background=job.recovery && !unsettled && (job.phase==='changes' || rescan) && page.next===null && !page.snapshotDue
      && await beginRecoveryWindow(tx,job.siteId);
    await tx.client.query(`UPDATE peer_project_passes SET lease=CASE WHEN $8 THEN lease END,lease_until=CASE WHEN $8 THEN lease_until END,failures=0,last_problem=NULL,
      checkpoint=$2,phase=CASE WHEN $3 THEN 'changes' ELSE phase END,snapshot_completed=snapshot_completed OR $3,processed=processed+$4,
      next_snapshot_at=CASE WHEN $3 THEN clock_timestamp()+interval '1 day' WHEN $7 THEN clock_timestamp() ELSE next_snapshot_at END,
      ready_at=least(next_audience_at,(SELECT min(greatest(q.ready_at,clock_timestamp())) FROM peer_project_issue_retries q WHERE q.site_id=$1 AND q.ready),
        clock_timestamp()+CASE WHEN $5 AND NOT $7 AND NOT EXISTS(SELECT FROM peer_project_issue_access a JOIN peer_sync_bindings b ON b.id=a.binding_id
        WHERE b.site_id=$1 AND a.releasing IS NOT NULL AND a.release_after IS NULL) AND NOT EXISTS(SELECT FROM peer_project_detail_pages d WHERE d.site_id=$1)
        AND NOT EXISTS(SELECT FROM peer_project_history_reads h WHERE h.site_id=$1)
        AND NOT EXISTS(SELECT FROM peer_project_missing_issues m WHERE m.site_id=$1)
        AND NOT EXISTS(SELECT FROM peer_project_environment_refs f WHERE f.site_id=$1 AND f.absence='withdrawing')
        AND NOT ($6 AND EXISTS(SELECT FROM peer_sync_bindings b WHERE b.site_id=$1 AND b.sync_ready_at<=clock_timestamp())) THEN interval '30 seconds' ELSE interval '0' END) WHERE site_id=$1`,
    [job.siteId,projectCheckpoint(snapshotPage,page,recoverDetails && completed?'complete':details,unsettled),completed,changed,
      !background && !unsettled && (job.phase==='changes' || rescan) && page.next===null,
      writesBack,job.phase==='changes' && Boolean(page.snapshotDue),goesOn]);
  }

  private async failure(job:Work,error:unknown) {
    const db=this.sources.store.db;
    if (error instanceof ConfigurationChanged) {
      await db.pool.query('UPDATE peer_project_passes SET lease=NULL,lease_until=NULL,ready_at=clock_timestamp() WHERE site_id=$1 AND lease=$2',
        [job.siteId,job.lease]);
      return;
    }
    const reason=error instanceof SourceFailure?error.reason:error instanceof ApiError?
      ([403,404].includes(error.getStatus())?'authorization':error.getStatus()<500?'invalid-response':'retry'):'retry';
    if (reason==='invalid-cursor') {
      await this.commit(job,async tx=>{
        await tx.client.query(`UPDATE peer_project_passes SET phase='snapshot',checkpoint=$2,lease=NULL,lease_until=NULL,
          ready_at=clock_timestamp()+interval '1 second' WHERE site_id=$1`,[job.siteId,snapshotStart(job.checkpoint)]);
      });
      return;
    }
    const code=error instanceof ApiError?(error.getResponse() as {error:{code:string}}).error.code:
      error instanceof SourceFailure && error.detail===dailyLimit?dailyLimit:reason;
    const wait=error instanceof SourceFailure?error.retryAfterMs:undefined;
    await db.pool.query(`UPDATE peer_project_passes SET lease=NULL,lease_until=NULL,last_problem=$5,
      failures=least(failures+1,12),state=CASE WHEN $3='authorization' THEN 'authorization'
      WHEN $3='invalid-response' THEN 'failed' ELSE state END,
      ready_at=clock_timestamp()+greatest(coalesce($4::float8,0),least(300000,1000*power(2,failures)))*interval '1 millisecond'
      WHERE site_id=$1 AND lease=$2`,[job.siteId,job.lease,reason,wait??null,code]);
    logger.warn('Project transfer interrupted ('+reason+')');
  }
}
