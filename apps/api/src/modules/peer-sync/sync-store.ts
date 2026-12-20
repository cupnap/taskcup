import {wakeRecovery} from './project-detail-queue';
import {Inject,Injectable} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import type {Actor,PeerSite,PeerSyncBinding,PeerSyncBindingInput,PeerSyncConfig,PeerSyncConfigInput,PeerSyncCredential,PeerSyncState} from '@taskcup/shared';
import {idSchema,issueLinkTypeSchema,peerSyncLocalField,searchPageSchema} from '@taskcup/shared';
import {AccessService,ApiError,Database,parse,wakeWorkOnCommit,type Transaction} from '../../core';
import {byName,queryPage} from '../../core/pagination';
import {requireOutgoingDomain} from '../../core/outbound-policy';
import {admittedAccount} from '../../core/selectable-people';
import {siteBaseUrl} from '../../core/site-settings';
import {requireLiveMutationToken} from '../../core/token-admission';
import {EcosystemJobs} from '../ecosystem-jobs';
import {IssueReader,recordIssueChanges,registerIssueExtension} from '../issues';
import {notifyIntegrationAdmins} from '../notifications';
import {QueryService} from '../query';
import {SecretStore} from '../secrets';
import type {ItemCursors} from './item-versions';
import {peerSyncWork,resumeStoppedPairs} from './schedule';
import {availablePeerSite,managePeerSites} from './sites';
import {requirePeerPairs} from './pair-support';

type Connection=Pick<Transaction['client'],'query'>;
export type SyncSite={
  id:string;projectId:string;provider:PeerSite['provider'];baseUrl:string;
  oauthPeerId:string|null;available:boolean;version:number;
};
export type OAuthGrant={access:string;refresh?:string;expiresAt:number;cloudId?:string;readSprintCatalogue?:boolean;readEstimateConfiguration?:boolean;ownerId:string};
export type StoredCredential=Extract<PeerSyncCredential,{kind:'token'}>
  | {kind:'taskcup-oauth';ownerId:string}
  | (Extract<PeerSyncCredential,{kind:'jira-oauth'}> & {grant?:OAuthGrant});
export type Config=Omit<PeerSyncConfig,'redirectUri'>;
export type Fingerprints=Partial<Record<string,string>>;
export type Baseline={local:Fingerprints;remote:Fingerprints;mappings:Fingerprints};
type BindingViewRow=Omit<PeerSyncBinding,'lastSyncedAt'> & {lastSyncedAt:Date|null};
export type StoredBinding=BindingViewRow & {
  issueId:string;siteId:string;remoteId:string|null;baseline:Baseline|null;itemCursors:ItemCursors;createSubmittedAt:Date|null;
  legacyBaseline?:Baseline|null;
  legacyObservedAt?:Date|null;
  legacyRemoteId?:string|null;
  legacyRemoteKey?:string|null;
};

export const syncSecret=(id:string)=>({namespace:'peer-sync.credentials',reference:id});
export const oauthPendingSecret=(id:string)=>({namespace:'peer-sync.oauth-pending',reference:id});
export const notFound=()=>new ApiError(404,'NOT_FOUND','Resource not found');
registerIssueExtension({key:'peerSync',history:{labelKey:'peer-sync.history'}});
export const stale=()=>new ApiError(409,'PEER_SYNC_STALE','Synchronization settings changed. Reload before editing.');
const bindingColumns=`b.id,concat(p.key,'-',i.number) AS "issueKey",b.remote_key AS "remoteKey",
  b.initial,CASE WHEN s.sync_access_revoked AND b.state IN ('pending','synced') THEN 'authorization-required' ELSE b.state END AS state,
  b.version,b.last_synced_at AS "lastSyncedAt"`;

export function viewBinding({id,issueKey,remoteKey,initial,state,version,lastSyncedAt}:BindingViewRow):PeerSyncBinding {
  return {id,issueKey,remoteKey,initial,state,version,lastSyncedAt:lastSyncedAt?.toISOString()??null};
}

@Injectable()
export class PeerSyncStore {
  constructor(@Inject(Database) readonly db:Database,@Inject(AccessService) readonly access:AccessService,
    @Inject(SecretStore) readonly secrets:SecretStore,@Inject(IssueReader) readonly reader:IssueReader,
    @Inject(EcosystemJobs) readonly jobs:EcosystemJobs,@Inject(QueryService) private readonly queries:QueryService) {}

  async site(client:Connection,projectId:string,siteId:string,lock?:'share'|'update') {
    const {rows:[row]}=await client.query<SyncSite>(`
      SELECT s.id,s.project_id AS "projectId",s.provider,
        coalesce(s.base_url,p.origin) AS "baseUrl",s.oauth_peer_id AS "oauthPeerId",s.version,
        s.enabled AND (p.id IS NULL OR (p.enabled AND p.deleted_at IS NULL)) AS available
      FROM peer_sites s
      LEFT JOIN oauth_peers p ON p.id=s.oauth_peer_id
      WHERE s.id=$1 AND s.project_id=$2 ${lock==='share'?'FOR SHARE OF s':lock==='update'?'FOR UPDATE OF s':''}`,[siteId,projectId]);
    if (!row) throw notFound();
    return row;
  }

  async authorize(tx:Transaction,actor:Actor,projectId:string,siteId:string) {
    await this.access.lockPermissionChanges(tx.client,'shared');
    await this.access.requireProject(actor,managePeerSites,projectId,tx.client,undefined,'write');
    const site=await this.site(tx.client,projectId,siteId,'update');
    await requireLiveMutationToken(tx.client,actor,projectId);
    return site;
  }

  async principal(client:Connection,actorId:string|null,lock=false):Promise<Actor> {
    const {rows:[account]}=await client.query<{id:string}>(`
      SELECT u.id FROM users u WHERE u.id=$1 AND u.service_account AND ${admittedAccount('u')}
        AND NOT EXISTS(SELECT FROM plugin_installations p WHERE p.account_id=u.id) ${lock?'FOR SHARE OF u':''}`,[actorId]);
    if (!account) throw notFound();
    return {id:account.id,sessionId:'',sysadmin:false};
  }

  async serviceAccounts(projectId:string,siteId:string,input:unknown) {
    const page=parse(searchPageSchema,input);
    await this.site(this.db.pool,projectId,siteId);
    return queryPage<{id:string;name:string}>(this.db,{
      sql:`SELECT u.id,u.name FROM users u WHERE u.service_account AND ${admittedAccount('u')}
        AND service_account_in_project(u.id,$1)
        AND NOT EXISTS(SELECT FROM plugin_installations p WHERE p.account_id=u.id)
        AND ($2::text IS NULL OR strpos(lower(u.name),lower($2))>0)`,
      values:[projectId,page.q],cursorContext:'peer-sync.service-accounts:'+projectId+':'+(page.q??''),
    },page,byName);
  }

  async unrestricted(client:Connection,issueId:string) {
    return Boolean((await client.query(`SELECT FROM issues WHERE id=$1 AND security_level_id IS NULL
      AND deleted_at IS NULL AND archived_at IS NULL`,[issueId])).rowCount);
  }

  async configuration(client:Connection,siteId:string,lock=false) {
    const {rows:[config]}=await client.query<Config>(`
      SELECT actor_id AS "actorId",version,enabled,sync_comments AS "syncComments",
        sync_attachments AS "syncAttachments",sync_worklogs AS "syncWorklogs",statuses,priorities,authentication,creation,
        field_mappings AS "fieldMappings",link_mappings AS "linkMappings",remote_projects AS "remoteProjects",
        CASE WHEN authorization_state='pending' AND oauth_deadline<=statement_timestamp() THEN 'required'
          WHEN authorization_state<>'pending' AND
            EXISTS(SELECT FROM peer_sites s WHERE s.id=site_id AND s.sync_access_revoked) THEN 'required'
          ELSE authorization_state END AS "authorization"
      FROM peer_sync_configurations WHERE site_id=$1 ${lock?'FOR UPDATE':''}`,[siteId]);
    return config;
  }

  async credentials(client:Connection,siteId:string) {
    const text=await this.secrets.read(client,syncSecret(siteId));
    return text ? JSON.parse(text) as StoredCredential : undefined;
  }

  async redirectUri(client:Connection) {
    return await siteBaseUrl(client)+'/api/peer-sync/oauth/callback';
  }

  private async view(client:Connection,config:Config|undefined) {
    if (!config) return null;
    return {...config,redirectUri:config.authentication==='jira-oauth'?await this.redirectUri(client):null};
  }

  async get(projectId:string,siteId:string) {
    const site=await this.site(this.db.pool,projectId,siteId);
    const configuration=await this.view(this.db.pool,await this.configuration(this.db.pool,siteId));
    const redirectUri=site.provider==='taskcup'?null:configuration?.redirectUri??await this.redirectUri(this.db.pool);
    return {configuration,redirectUri};
  }

  async save(actor:Actor,projectId:string,siteId:string,input:PeerSyncConfigInput) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      const site=await this.authorize(tx,actor,projectId,siteId);
      const previous=await this.configuration(client,siteId,true);
      if ((previous?.version??0)!==input.version || previous?.version===2147483647) throw stale();
      if (input.enabled) requirePeerPairs(site.provider);
      if (input.actorId && (input.enabled || input.actorId!==previous?.actorId)) {
        const principal=await this.principal(client,input.actorId,true);
        if (!await this.access.can(principal,'project.view',{projectId},client,'read')) throw notFound();
        if (input.creation?.tql) await this.queries.matchingIssues(client,principal,input.creation.tql,[projectId],randomUUID(),1);
      }
      if (input.enabled) await requireOutgoingDomain(client,new URL(site.baseUrl));
      const statusIds=input.statuses.map(mapping=>mapping.localId);
      const priorityIds=input.priorities.map(mapping=>mapping.localId);
      const {rows:[result]}=await client.query<{valid:boolean}>(`
        SELECT (SELECT count(*) FROM issue_statuses WHERE project_id=$1 AND id=ANY($2::uuid[]))=cardinality($2::uuid[])
          AND (SELECT count(*) FROM project_issue_priorities WHERE project_id=$1 AND id=ANY($3::uuid[]))=cardinality($3::uuid[]) AS valid`,
      [projectId,statusIds,priorityIds]);
      if (!result?.valid) throw notFound();
      if (site.provider==='taskcup' && input.creation &&
        (!idSchema.safeParse(input.creation.project).success || !idSchema.safeParse(input.creation.type).success))
        throw new ApiError(400,'INVALID_INPUT','Taskcup counterparts use project and issue type IDs');
      const fieldMappings=input.fieldMappings??previous?.fieldMappings??[];
      const linkMappings=input.linkMappings??previous?.linkMappings??[];
      const remoteProjects=input.remoteProjects??previous?.remoteProjects??[];
      const creation=input.creation===undefined?previous?.creation??null:input.creation;
      if (site.provider==='taskcup' && linkMappings.some(mapping=>mapping.inward || !issueLinkTypeSchema.safeParse(mapping.remoteType).success))
        throw new ApiError(400,'INVALID_INPUT','Taskcup counterparts use the direction key as their link type');
      if (linkMappings.length && (await client.query(`
        SELECT key FROM (
          SELECT outward_key AS key FROM issue_link_types WHERE retired_at IS NULL
          UNION SELECT inward_key FROM issue_link_types WHERE retired_at IS NULL
        ) directions WHERE key=ANY($1::text[])`,[linkMappings.map(mapping=>mapping.localType)])).rowCount!==linkMappings.length) throw notFound();
      if (fieldMappings.some(mapping=>site.provider==='taskcup'? !peerSyncLocalField.safeParse(mapping.remoteField).success
        : !/^(?:issuetype|assignee|parent|components|fixVersions|versions|environment|resolution|customfield_[0-9]+)$/u.test(mapping.remoteField)))
        throw new ApiError(400,'INVALID_INPUT','The selected remote field is not available for synchronization');
      const custom=fieldMappings.map(({localField})=>localField).filter(field=>field.startsWith('customFields.'))
        .map(field=>field.slice('customFields.'.length));
      if (custom.length && (await client.query(`
        SELECT d.id FROM customfield_definitions d WHERE d.id=ANY($2::uuid[]) AND d.kind NOT IN ('project','hidden-switch','readonly')
          AND EXISTS(SELECT FROM issue_types t WHERE t.project_id=$1 AND t.available AND customfield_visible(d,t.project_id,t.id))`,
      [projectId,custom])).rowCount!==custom.length) throw notFound();
      if (!previous && !input.credential) throw new ApiError(400,'INVALID_INPUT','Choose an authentication method');
      if (previous && input.credential?.kind==='token' && !site.provider.startsWith('jira-')) {
        const old=await this.credentials(client,siteId);
        if (old?.kind!=='token' || old.token!==input.credential.token) {
          await client.query(`INSERT INTO peer_project_recovery_limits AS l(source_site_id,next_at,generation) VALUES($1,'-infinity',1)
            ON CONFLICT(source_site_id) DO UPDATE SET next_at=excluded.next_at,pace=1,generation=l.generation+1`,[siteId]);
          await wakeRecovery(client,siteId,true);
          await client.query(`WITH cleared AS (DELETE FROM peer_project_source_cooldowns WHERE source_site_id=$1 RETURNING source_site_id)
            UPDATE peer_project_passes SET ready_at=statement_timestamp() WHERE source_site_id IN (SELECT source_site_id FROM cleared)
              AND state='running'`,[siteId]);
        }
      }
      if (input.credential) await this.setCredential(tx,site,actor,input.credential);
      const authentication=input.credential?.kind??previous!.authentication;
      const authorization=input.credential
        ? input.credential.kind==='token'?'configured':'required'
        : previous!.authorization==='pending'?'required':previous!.authorization;
      await client.query(`
        INSERT INTO peer_sync_configurations(site_id,actor_id,version,enabled,sync_comments,sync_attachments,statuses,
          priorities,authentication,authorization_state,creation,field_mappings,sync_worklogs,link_mappings,remote_projects)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$12,$13,$14,$15,$16)
        ON CONFLICT(site_id) DO UPDATE SET actor_id=excluded.actor_id,version=excluded.version,enabled=excluded.enabled,
          sync_comments=excluded.sync_comments,sync_attachments=excluded.sync_attachments,statuses=excluded.statuses,
          priorities=excluded.priorities,authentication=excluded.authentication,authorization_state=excluded.authorization_state,
          oauth_state_hash=NULL,oauth_deadline=NULL,oauth_user_id=NULL,oauth_session_id=NULL,oauth_request_id=NULL,
          authorization_notified=CASE WHEN $11 THEN false ELSE peer_sync_configurations.authorization_notified END,
          creation=excluded.creation,field_mappings=excluded.field_mappings,sync_worklogs=excluded.sync_worklogs,
          link_mappings=excluded.link_mappings,remote_projects=excluded.remote_projects`,
      [siteId,input.actorId,input.version+1,input.enabled,input.syncComments,input.syncAttachments,
        JSON.stringify(input.statuses),JSON.stringify(input.priorities),authentication,authorization,Boolean(input.credential),
        JSON.stringify(creation),JSON.stringify(fieldMappings),
        input.syncWorklogs??previous?.syncWorklogs??false,JSON.stringify(linkMappings),JSON.stringify(remoteProjects)]);
      if (remoteProjects.length || creation) await client.query(`
        DELETE FROM peer_sync_legacy_pair_scope scope USING peer_sync_bindings binding
        WHERE binding.site_id=$1 AND binding.id=scope.binding_id`,[siteId]);
      await this.secrets.remove(client,oauthPendingSecret(siteId));
      if (input.credential || (!previous?.enabled && input.enabled))
        await client.query(`UPDATE peer_sites SET sync_poll_at=now()+interval '30 seconds',sync_cursor=NULL,
          sync_access_revoked=CASE WHEN $2 THEN false ELSE sync_access_revoked END WHERE id=$1`,[siteId,Boolean(input.credential)]);
      if (previous && (input.credential || (!previous.enabled && input.enabled))) await resumeStoppedPairs(client,siteId);
      if (input.enabled) wakeWorkOnCommit(client,peerSyncWork);
      tx.publish({type:'peer-sync.configuration.changed',payload:{projectId,siteId}});
      return (await this.view(client,await this.configuration(client,siteId)))!;
    });
  }

  private async setCredential(tx:Transaction,site:SyncSite,actor:Actor,credential:PeerSyncCredential) {
    if ((credential.kind==='taskcup-oauth' && (site.provider!=='taskcup' || actor.token || !actor.sessionId)) ||
        (credential.kind==='jira-oauth' && !site.provider.startsWith('jira-')) ||
        (credential.kind==='token' && site.provider!=='jira-cloud' && (credential.email || credential.cloudId)) ||
        (credential.kind==='token' && site.provider==='jira-cloud' && !credential.email) ||
        (credential.kind==='token' && Boolean(credential.apiKey)!==(site.provider==='trello')))
      throw new ApiError(400,'INVALID_INPUT','This authentication method is incompatible with the site');
    const stored:StoredCredential=credential.kind==='taskcup-oauth'?{...credential,ownerId:actor.id}:credential;
    await this.secrets.put(tx.client,syncSecret(site.id),JSON.stringify(stored));
  }

  async binding(client:Connection,siteId:string,bindingId:string,lock=false,scope?:{actor:Actor;projectId:string}) {
    const visible=scope?this.access.visibleIssues(scope.actor):undefined;
    const values=visible?.values??[];
    const siteIndex=values.length+1;
    const source=visible?`(${visible.sql})`:'issues';
    const {rows:[row]}=await client.query<StoredBinding>(`
      SELECT ${bindingColumns},b.site_id AS "siteId",b.issue_id AS "issueId",b.remote_id AS "remoteId",b.baseline,
        b.item_cursors AS "itemCursors",b.create_submitted_at AS "createSubmittedAt",
        legacy.remote_id AS "legacyRemoteId",legacy.remote_key AS "legacyRemoteKey",
        CASE WHEN b.legacy_field_baseline='{}'::jsonb THEN b.baseline ELSE b.legacy_field_baseline END AS "legacyBaseline",
        b.remote_observed_at AS "legacyObservedAt"
      FROM peer_sync_bindings b JOIN peer_sites s ON s.id=b.site_id JOIN ${source} i ON i.id=b.issue_id
        JOIN projects p ON p.id=i.project_id LEFT JOIN peer_sync_legacy_pair_scope legacy ON legacy.binding_id=b.id
        WHERE b.site_id=$${siteIndex} AND b.id=$${siteIndex+1}
        ${scope?`AND i.project_id=$${siteIndex+2}`:''} ${lock?'FOR UPDATE OF b':''}`,
    [...values,siteId,bindingId,...scope?[scope.projectId]:[]]);
    if (!row) throw notFound();
    return row;
  }

  async getBinding(actor:Actor,projectId:string,siteId:string,bindingId:string) {
    await this.site(this.db.pool,projectId,siteId);
    return viewBinding(await this.binding(this.db.pool,siteId,bindingId,false,{actor,projectId}));
  }

  async listBindings(actor:Actor,projectId:string,siteId:string,query:unknown) {
    await this.site(this.db.pool,projectId,siteId);
    const {sql,values}=this.access.visibleIssues(actor);
    const page=parse(searchPageSchema,query);
    const start=values.length;
    const result=await queryPage<BindingViewRow & {name:string}>(this.db,{
      sql:`SELECT b.id,coalesce(b.remote_key,'') AS name FROM peer_sync_bindings b
        WHERE b.site_id=$${start+1}
        AND (SELECT v.project_id FROM (${sql}) v WHERE v.id=b.issue_id LIMIT 1)=$${start+2}
        AND ($${start+3}::text IS NULL OR strpos(lower(b.remote_key),lower($${start+3}))>0)`,
      expand:`SELECT ${bindingColumns} FROM peer_sync_bindings b JOIN peer_sites s ON s.id=b.site_id
        JOIN issues i ON i.id=b.issue_id JOIN projects p ON p.id=i.project_id WHERE b.id=q.id`,
      values:[...values,siteId,projectId,page.q],cursorContext:'peer-sync.binding:'+siteId+':'+actor.id+':'+(page.q??''),
      tupleCursor:true,
    },page,byName);
    return {...result,items:result.items.map(viewBinding)};
  }

  async admitBinding(tx:Transaction,actor:Actor,projectId:string,siteId:string,input:PeerSyncBindingInput) {
    const {client}=tx;
    await this.access.lockPermissionChanges(client,'shared');
    const issue=await this.reader.find(actor,{key:input.issueKey},client,true).catch((error:unknown)=>{
      if (error instanceof ApiError && error.getStatus()===404) throw notFound();
      throw error;
    });
    if (issue.projectId!==projectId || !await this.unrestricted(client,issue.id)) throw notFound();
    await this.access.requireProject(actor,'issue.edit',projectId,client,issue.id,'write');
    await requireLiveMutationToken(client,actor,projectId);
    const site=await this.site(client,projectId,siteId,'share');
    const config=await this.configuration(client,siteId);
    if (!site.available || !config?.enabled) throw notFound();
    const principal=await this.principal(client,config.actorId,true);
    if (!await this.reader.canRead(principal,issue.id,projectId,false,client)) throw notFound();
    if (input.createRemote && !config.creation)
      throw new ApiError(409,'PEER_SYNC_CREATE_DISABLED','Configure a remote project and type first');
    return {issue,site,config};
  }

  async createBinding(tx:Transaction,admitted:{issue:{id:string;projectId:string};site:SyncSite},actor:Actor,input:PeerSyncBindingInput) {
    const {site,issue}=admitted;
    const row=await this.insertBinding(tx,site,issue,actor,input.remoteKey??null,input.createRemote?'taskcup':input.initial);
    if (!row) throw new ApiError(409,'PEER_SYNC_BINDING_EXISTS','An issue in this pair is already synchronized');
    await tx.client.query('DELETE FROM peer_sync_unlinked WHERE site_id=$1 AND issue_id=$2',[site.id,issue.id]);
    return viewBinding(await this.binding(tx.client,site.id,row.id));
  }

  private async insertBinding(tx:Transaction,site:SyncSite,issue:{id:string;projectId:string},actor:Actor,
    remoteKey:string|null,initial:PeerSyncBindingInput['initial']) {
    const {rows:[row]}=await tx.client.query<{id:string}>(`
      INSERT INTO peer_sync_bindings(site_id,issue_id,remote_key,initial,sync_ready_at)
      VALUES($1,$2,$3,$4,statement_timestamp()) ON CONFLICT DO NOTHING RETURNING id`,
    [site.id,issue.id,remoteKey,initial]);
    if (row) {
      await recordIssueChanges(tx,issue,actor.id,[{field:'peerSync',before:null,after:'linked'}]);
      tx.publish({type:'peer-sync.binding.changed',payload:{projectId:issue.projectId,issueId:issue.id,bindingId:row.id,operation:'linked'}});
      wakeWorkOnCommit(tx.client,peerSyncWork);
    }
    return row;
  }

  async evaluateRules(projectId:string,issueId:string) {
    const {rows:sites}=await this.db.pool.query<{id:string}>(`
      SELECT s.id FROM peer_sites s JOIN peer_sync_configurations c ON c.site_id=s.id
      WHERE s.project_id=$1 AND s.enabled AND c.enabled AND c.creation->>'tql' IS NOT NULL
        AND NOT EXISTS(SELECT FROM peer_sync_bindings b WHERE b.site_id=s.id AND b.issue_id=$2)
        AND NOT EXISTS(SELECT FROM peer_sync_unlinked u WHERE u.site_id=s.id AND u.issue_id=$2)`,[projectId,issueId]);
    for (const {id} of sites) await this.db.transaction(async tx=>{
      const {client}=tx;
      await this.access.lockPermissionChanges(client,'shared');
      const site=await this.site(client,projectId,id,'share');
      const config=await this.configuration(client,id);
      if (!site.available || !config?.enabled || !config.creation?.tql || !await this.unrestricted(client,issueId)) return;
      const actor=await this.principal(client,config.actorId,true);
      const issue=await this.reader.find(actor,{id:issueId},client,true);
      if (issue.projectId!==projectId || !await this.access.can(actor,'issue.edit',{projectId,issueId},client,'write')) return;
      const matches=await this.queries.matchingIssues(client,actor,config.creation.tql,[projectId],issueId,1);
      const unlinked=await client.query('SELECT FROM peer_sync_unlinked WHERE site_id=$1 AND issue_id=$2',[site.id,issueId]);
      if (matches.length && !unlinked.rowCount) await this.insertBinding(tx,site,issue,actor,null,'taskcup');
    }).catch((error:unknown)=>{
      // Disappeared or newly restricted sources are intentionally ignored by a creation rule.
      if (!(error instanceof ApiError) || ![403,404].includes(error.getStatus())) throw error;
    });
  }

  async cardBindings(actor:Actor,issueKey:string,query:unknown) {
    const page=parse(searchPageSchema,query);
    return this.db.transaction(async ({client})=>{
      await this.access.lockPermissionChanges(client,'shared');
      const issue=await this.reader.find(actor,{key:issueKey},client);
      const result=await queryPage<BindingViewRow & {name:string;siteId:string;reporter:string|null}>(this.db,{
        sql:`SELECT ${bindingColumns},s.name,s.id AS "siteId",
          CASE WHEN b.state='synced' AND c.enabled AND ${availablePeerSite('peer')} AND NOT s.sync_access_revoked
            AND b.last_synced_at>statement_timestamp()-interval '7 hours' THEN b.remote_snapshot->>'reporter' END AS reporter
          FROM peer_sync_bindings b
          JOIN peer_sites s ON s.id=b.site_id JOIN peer_sync_configurations c ON c.site_id=s.id
          JOIN issues i ON i.id=b.issue_id JOIN projects p ON p.id=i.project_id
          LEFT JOIN oauth_peers peer ON peer.id=s.oauth_peer_id
          WHERE b.issue_id=$1 AND s.project_id=$2
            AND ($3::text IS NULL OR strpos(lower(s.name),lower($3))>0)`,
        values:[issue.id,issue.projectId,page.q],cursorContext:'peer-sync.card:'+issue.id+':'+(page.q??''),
      },page,byName,client);
      return {...result,items:result.items.map(binding=>({...viewBinding(binding),siteId:binding.siteId,siteName:binding.name,
        ...binding.reporter&&{remoteReporter:binding.reporter}}))};
    });
  }

  async removeBinding(actor:Actor,projectId:string,siteId:string,bindingId:string,version:number) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      await this.authorize(tx,actor,projectId,siteId);
      const binding=await this.binding(client,siteId,bindingId,true,{actor,projectId});
      await this.access.requireProject(actor,'issue.edit',projectId,client,binding.issueId,'write');
      if (binding.version!==version) throw stale();
      await client.query('DELETE FROM peer_sync_bindings WHERE id=$1',[binding.id]);
      await client.query('INSERT INTO peer_sync_unlinked(site_id,issue_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[siteId,binding.issueId]);
      await recordIssueChanges(tx,{id:binding.issueId,projectId},actor.id,[{field:'peerSync',before:'linked',after:null}]);
      tx.publish({type:'peer-sync.binding.changed',payload:{projectId,issueId:binding.issueId,bindingId,operation:'unlinked'}});
    });
  }

  async recordState(tx:Transaction,site:SyncSite,binding:StoredBinding,state:PeerSyncState) {
    await tx.client.query(`UPDATE peer_sync_bindings SET state=$2,
      last_synced_at=CASE WHEN $2='synced' THEN statement_timestamp() ELSE last_synced_at END WHERE id=$1`,[binding.id,state]);
    if (binding.state!==state && state!=='pending') tx.publish({type:'peer-sync.binding.changed',payload:{
      projectId:site.projectId,issueId:binding.issueId,bindingId:binding.id,operation:state==='synced'?'synchronized':'unavailable',
    }});
    if (binding.state!==state && (state==='authorization-required' || state==='remote-unavailable')) await this.noticeUnavailable(tx,site);
  }

  async noticeUnavailable(tx:Transaction,site:SyncSite) {
    const {rowCount}=await tx.client.query(`UPDATE peer_sync_configurations SET authorization_notified=true
      WHERE site_id=$1 AND NOT authorization_notified`,[site.id]);
    if (rowCount) await notifyIntegrationAdmins(tx,this.access,site.projectId,managePeerSites,'peer-sync.authorization-required');
  }

  async revokeSiteAccess(tx:Transaction,site:SyncSite) {
    await tx.client.query(`UPDATE peer_sites SET sync_access_revoked=true,sync_poll_at=NULL
      WHERE id=$1 AND NOT sync_access_revoked`,[site.id]);
    await this.noticeUnavailable(tx,site);
  }
}
