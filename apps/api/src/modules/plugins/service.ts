import { Inject, Injectable } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { pluginManifestSchema, scopesForAction, type Actor, type PluginEnvironment, type PluginInstallUpdateSource, type PluginManifest } from '@taskcup/shared';
import { AccessService, ApiError, Database, notFound, parse, wakeWorkOnCommit, type Transaction } from '../../core';
import { appendAudit } from '../../core/audit';
import { siteOutbound } from '../../core/outbound';
import { pluginAdminScope } from '../../core/plugin-context';
import { refreshRuntimeJobs, resetPluginSchedule } from '../../core/plugin-runtime';
import { requireLiveMutationToken } from '../../core/token-admission';
import { Roster } from '../members';
import { SecretStore } from '../secrets';
import { insertApiToken, insertServiceAccount } from '../tokens';
import { cancelPending, webhookSecret, WebhookSubscriptions } from '../webhooks';
import { pluginServiceOrigin, validateSourceKey } from './origin';
import { validateArchive } from './archives';
import { migratePluginEntities, validateEntityCompatibility } from './entities';
import { checkPluginSqlRole, dropPluginSqlStorage, ensurePluginSqlRole, hasPluginSqlRole, migratePluginSqlStorage, validatePluginSqlStorage } from './sql-store';

export const signingRef = (id:string) => ({namespace:'plugin-signing',reference:id});
export const jobRef = (id:string) => ({namespace:'plugin-operation',reference:id});
export const pluginReleaseWork = 'plugins.releases';
export const missingPlugin = notFound;
const conflict = () => new ApiError(409,'PLUGIN_CHANGED','Plugin installation changed or an operation is pending');
const manualDisable = () => new ApiError(409,'PLUGIN_ACCOUNT_DISABLED','The plugin service account was disabled by an administrator');
const secret = () => randomBytes(32).toString('base64url');
// An API token can hand an app no more access than it has itself. Every scope includes read.
function requireCredentialCovers(actor:Actor,manifest:PluginManifest) {
  const granted=actor.token?.scopes;
  if (!granted) return;
  const readable=scopesForAction('issue.view');
  if (manifest.scopes.every(scope=>scope==='read' ? granted.some(own=>readable.includes(own)) : granted.includes(scope))) return;
  throw new ApiError(403,'PLUGIN_SCOPE_EXCEEDS_TOKEN','The app requests access beyond the scopes of this API token');
}
export type EventName = 'installed'|'updated'|'enabled'|'disabled'|'uninstalled';
export type Operation = {id:string; key:string; event:EventName; manifest:PluginManifest; installation_id:string;
  project_ids:string[]|null; archive_id:string|null; actor_id:string; lease:string; failures:number;
  phase:'notify'|'activate'|'compensate'; staged_token_id:string|null; rotation:boolean; compensation_id:string|null;
  initial_update_source:PluginInstallUpdateSource|null;environment:PluginEnvironment};
export type Credentials = {sharedSecret:string; apiToken?:string};
type Installation = {id:string; manifest:PluginManifest; enabled:boolean; account_id:string; project_ids:string[]|null;
  token_id:string|null; previous_token_id:string|null; archive_id:string|null; previous_archive_id:string|null;
  previous_manifest:PluginManifest|null; error_code:string|null; environment:PluginEnvironment};
type Install = {manifest:PluginManifest; projectId?:string; projectIds?:string[]; archiveId?:string; expectedVersion?:string;
  sha256?:string;initialUpdateSource?:PluginInstallUpdateSource;environment?:PluginEnvironment};
export const operationColumns = `id,key,manifest->>'key' AS "applicationKey",environment,event,status,
  created_at AS "createdAt",error_code AS "errorCode",attempts`;
export async function lockKey(client: PoolClient,key:string) {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,1400))',[key]);
}
function deploymentKey(key:string,environment:PluginEnvironment) {
  if (environment==='production') return key;
  const hash=createHash('sha256').update(key).digest('hex');
  return (environment==='development'?'trk.dev.':'trk.stage.')+hash;
}

@Injectable()
export class PluginService {
  constructor(@Inject(Database) readonly db:Database, @Inject(AccessService) private readonly access:AccessService,
    @Inject(Roster) private readonly roster:Roster, @Inject(WebhookSubscriptions) private readonly hooks:WebhookSubscriptions,
    @Inject(SecretStore) readonly secrets:SecretStore) {}

  async preview(input:{manifest:PluginManifest}|{url:string}) {
    if ('manifest' in input) return input.manifest;
    const failure=()=>new ApiError(400,'PLUGIN_MANIFEST','Could not load manifest from this URL');
    const res=await siteOutbound(this.db.pool).request(input.url,{maxRedirects:2,captureBytes:65537}).catch((error:unknown)=>{
      if (error instanceof ApiError && error.getStatus()>=500) throw failure();
      throw error;
    });
    if (res.status!==200 || res.body.length>65536) throw failure();
    let json:unknown;
    try { json=JSON.parse(res.body.toString('utf8')); } catch { throw failure(); }
    return parse(pluginManifestSchema,json);
  }

  adminFilter(actor:Actor,db:Pick<PoolClient,'query'>=this.db.pool) {
    return pluginAdminScope(this.access,actor,db);
  }

  private async authorizeScope(actor:Actor,projects:string[]|null,db:Pick<PoolClient,'query'>,write:boolean,events:boolean) {
    if (!await this.access.can(actor,'plugins.configure',{},db)) throw new ApiError(403,'FORBIDDEN','Permission denied');
    if (!projects && !await this.access.can(actor,'plugins.manage',{},db))
      throw new ApiError(403,'FORBIDDEN','Site-wide installation requires a system administrator');
    for (const project of projects??[])
      await this.access.requireProject(actor,'project.members.manage',project,db,undefined,write?'write':'read');
    if (events) for (const project of projects??[null]) await this.hooks.authorize(actor,project,db,write);
  }

  private async installation(client:PoolClient,key:string) {
    return (await client.query<Installation>('SELECT * FROM plugin_installations WHERE key=$1 FOR UPDATE',[key])).rows[0];
  }

  async submit(actor:Actor, input:Install, automaticSource?:{id:string;revision:number}) {
    const m=input.manifest;
    const projects=(input.projectIds??(input.projectId?[input.projectId]:null))?.map(id=>id.toLowerCase()).sort()??null;
    const environment=input.environment??'production';
    const isTest=environment!=='production';
    const key=deploymentKey(m.key,environment);
    if (isTest && !projects?.length)
      throw new ApiError(400,'PLUGIN_ENVIRONMENT_PROJECT','Select at least one project for this deployment');
    await this.authorizeScope(actor,projects,this.db.pool,true,!!m.events.length);
    requireCredentialCovers(actor,m);
    if (isTest && !await this.access.can(actor,'plugins.manage'))
      throw new ApiError(403,'FORBIDDEN','Test deployments require a system administrator');
    if (m.kind==='remote') await siteOutbound(this.db.pool).check(pluginServiceOrigin(m.baseUrl));
    if (m.kind==='static' && !input.archiveId || input.sha256 && !input.archiveId)
      throw new ApiError(400,'PLUGIN_INSTALL_INPUT','Supply the plugin archive');
    if (input.initialUpdateSource) {
      if (!input.archiveId || !input.sha256)
        throw new ApiError(400,'PLUGIN_INSTALL_INPUT','Supply a verified ZIP archive to configure its update source');
      pluginServiceOrigin(input.initialUpdateSource.url);
      validateSourceKey(input.initialUpdateSource.publicKey);
    }
    return this.db.transaction(async tx=>{
      const {client}=tx;
      await lockKey(client,key);
      const old=await this.installation(client,key);
      await requireLiveMutationToken(client,actor);
      if (!old && !isTest && /^trk\.(?:dev|stage)\.[a-f0-9]{64}$/.test(key))
        throw new ApiError(400,'PLUGIN_ENVIRONMENT_KEY','This deployment key is reserved');
      if (automaticSource) {
        if (old?.id!==automaticSource.id || !old.enabled) throw conflict();
        const source=await client.query('SELECT 1 FROM plugin_update_sources WHERE id=$1 AND revision=$2 AND enabled FOR SHARE',
          [automaticSource.id,automaticSource.revision]);
        if (!source.rowCount) throw conflict();
      }
      if (old) {
        await this.requireManaged(client,actor,old);
        if (old.environment!==environment || old.manifest.key!==m.key) throw conflict();
        if (!input.expectedVersion || old.manifest.version!==input.expectedVersion || old.manifest.version===m.version ||
            old.manifest.kind!==m.kind || (old.manifest.kind==='remote' && m.kind==='remote' &&
            new URL(old.manifest.baseUrl).origin!==new URL(m.baseUrl).origin) ||
            JSON.stringify([...(old.project_ids??[])].sort())!==JSON.stringify(projects??[])) throw conflict();
      } else if (input.expectedVersion!==undefined) throw conflict();
      if (await this.pendingConfiguration(client,key)) throw conflict();
      if (old) {
        await validateEntityCompatibility(client,old.id,m);
        await validatePluginSqlStorage(client,old.id,m);
      }
      await checkPluginSqlRole(client,old?.id,m);
      await this.authorizeScope(actor,projects,client,true,!!m.events.length);
      if ((input.initialUpdateSource || isTest || automaticSource) && !await this.access.can(actor,'plugins.manage',{},client))
        throw new ApiError(403,'FORBIDDEN','This configuration requires a system administrator');
      if (input.archiveId) await validateArchive(client,input.archiveId,actor.id,m,input.sha256);
      return this.enqueueRelease(tx,actor,m,projects,input.archiveId,environment,old,input.initialUpdateSource);
    });
  }

  async rollback(actor:Actor,key:string,expectedVersion:string) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      await lockKey(client,key);
      const old=await this.installation(client,key);
      await requireLiveMutationToken(client,actor);
      if (!old) throw missingPlugin();
      await this.requireManaged(client,actor,old);
      const manifest=old.previous_manifest;
      if (!manifest || old.manifest.version!==expectedVersion || await this.pendingConfiguration(client,key)) throw conflict();
      requireCredentialCovers(actor,manifest);
      if (old.environment!=='production' && !await this.access.can(actor,'plugins.manage',{},client))
        throw new ApiError(403,'FORBIDDEN','Test deployments require a system administrator');
      await validateEntityCompatibility(client,old.id,manifest);
      await validatePluginSqlStorage(client,old.id,manifest);
      await checkPluginSqlRole(client,old.id,manifest);
      await this.authorizeScope(actor,old.project_ids,client,true,!!manifest.events.length);
      const {rowCount} = await client.query('UPDATE plugin_update_sources SET enabled=false,revision=revision+1 WHERE id=$1 AND enabled',[old.id]);
      if (rowCount) wakeWorkOnCommit(client,pluginReleaseWork);
      return this.enqueueRelease(tx,actor,manifest,old.project_ids,old.previous_archive_id,old.environment,old);
    });
  }

  private async enqueueRelease(tx:Transaction,actor:Actor,manifest:PluginManifest,projects:string[]|null,
    archive:string|undefined|null,environment:PluginEnvironment,old?:Installation,initialUpdateSource?:PluginInstallUpdateSource) {
    const id=randomUUID(), installation=old?.id??randomUUID();
    const sharedSecret=old ? await this.secrets.read(tx.client,signingRef(installation)) : secret();
    if (!sharedSecret) throw conflict();
    await this.secrets.put(tx.client,jobRef(id),JSON.stringify({sharedSecret,apiToken:'trk_'+secret()}));
    return this.enqueue(tx,id,old?'updated':'installed',installation,manifest,actor.id,projects,archive,environment,false,initialUpdateSource);
  }

  private async pendingConfiguration(client:PoolClient,key:string) {
    return (await client.query("SELECT 1 FROM plugin_operations WHERE key=$1 AND event IN ('installed','updated') AND status='pending'",[key])).rowCount;
  }

  private async enqueue(tx:Transaction,id:string,event:EventName,installation:string,m:PluginManifest,actor:string,
    projects:string[]|null,archive:string|undefined|null,environment:PluginEnvironment,rotation=false,initialUpdateSource?:PluginInstallUpdateSource) {
    const key=deploymentKey(m.key,environment);
    await tx.client.query('INSERT INTO plugin_operation_owners(id) VALUES($1) ON CONFLICT DO NOTHING',[key]);
    tx.publish({type:'plugins.operation',payload:{operationId:id}});
    const {rows:[job]}=await tx.client.query(
      `INSERT INTO plugin_operations(id,key,event,status,actor_id,installation_id,manifest,project_ids,archive_id,environment,rotation,initial_update_source)
       VALUES($1,$2,$3,'pending',$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${operationColumns}`,
      [id,key,event,actor,installation,m,projects,archive,environment,rotation,initialUpdateSource??null]);
    return job;
  }

  private async requireManaged(client:PoolClient,actor:Actor,installation:Installation) {
    const scope=await this.adminFilter(actor,client);
    const result=await client.query(`SELECT 1 FROM plugin_installations p WHERE ${scope.sql}
      AND p.id=$${scope.values.length+1}`,[...scope.values,installation.id]);
    if (!result.rowCount) throw missingPlugin();
  }

  async change(actor:Actor,key:string,event:'enabled'|'disabled'|'uninstalled',expectedVersion?:string) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      await lockKey(client,key);
      const old=await this.installation(client,key);
      await requireLiveMutationToken(client,actor);
      if (!old) throw missingPlugin();
      await this.requireManaged(client,actor,old);
      if (expectedVersion!==undefined && old.manifest.version!==expectedVersion) throw conflict();
      const enabled=event==='enabled';
      await this.authorizeScope(actor,old.project_ids,client,enabled,enabled && !!old.manifest.events.length);
      if (event!=='uninstalled' && enabled===old.enabled) throw conflict();
      if (enabled) {
        requireCredentialCovers(actor,old.manifest);
        await ensurePluginSqlRole(client,old.id,old.manifest);
        const error=await this.enableError(client,old);
        if (error==='PLUGIN_ACCOUNT_DISABLED') throw manualDisable();
        if (error) throw new ApiError(409,error,'Update the plugin before enabling it');
      }
      const id=randomUUID();
      const sharedSecret=await this.secrets.read(client,signingRef(old.id));
      if (!sharedSecret) throw conflict();
      await this.secrets.put(client,jobRef(id),JSON.stringify({sharedSecret}));
      if (event==='uninstalled') {
        await client.query('UPDATE users SET active=false WHERE id=$1',[old.account_id]);
        await client.query('UPDATE api_tokens SET revoked_at=coalesce(revoked_at,now()) WHERE owner_id=$1',[old.account_id]);
        await this.eraseHooks(client,old.id);
        await dropPluginSqlStorage(client,old.id);
        await client.query('DELETE FROM plugin_installations WHERE id=$1',[old.id]);
        await client.query('DELETE FROM plugin_archives WHERE id=ANY($1::uuid[])',[[old.archive_id,old.previous_archive_id]]);
        await this.secrets.remove(client,signingRef(old.id));
      } else await this.setEnabled(client,old.id,enabled,null,actor.id);
      tx.publish({type:'plugins.deployment.changed',payload:{installationId:old.id,operation:event,environment:old.environment}});
      return this.enqueue(tx,id,event,old.id,old.manifest,actor.id,old.project_ids,old.archive_id,old.environment);
    });
  }

  private async accountActive(client:PoolClient,id:string) {
    return !!(await client.query('SELECT 1 FROM users WHERE id=$1 AND active FOR SHARE',[id])).rowCount;
  }

  private async enableError(client:PoolClient,installation:Installation) {
    if (!await this.accountActive(client,installation.account_id)) return 'PLUGIN_ACCOUNT_DISABLED';
    if (installation.error_code) return installation.error_code;
    if (!await hasPluginSqlRole(client,installation.id,installation.manifest)) return 'PLUGIN_SQL_ROLE_UNAVAILABLE';
    const token=await client.query(
      'SELECT 1 FROM api_tokens WHERE id=$1 AND revoked_at IS NULL AND expires_at>now()',[installation.token_id]);
    return token.rowCount ? null : 'PLUGIN_TOKEN_UNAVAILABLE';
  }

  async queuedEnableError(client:PoolClient,job:Operation) {
    const installation=await this.installation(client,job.key);
    if (installation?.id!==job.installation_id) return 'PLUGIN_CHANGED';
    return await this.enableError(client,installation) ?? (installation.enabled ? null : 'PLUGIN_CHANGED');
  }

  private async setEnabled(client:PoolClient,id:string,enabled:boolean,error:string|null=null,actorId:string|null=null) {
    const {rows:[installation]}=await client.query<{manifest:PluginManifest}>(
      'UPDATE plugin_installations SET enabled=$2,error_code=coalesce($3,error_code) WHERE id=$1 RETURNING manifest',[id,enabled,error]);
    if (installation) await this.updateRuntime(client,id,installation.manifest,enabled,actorId);
    const {rows}=await client.query<{id:string}>(`UPDATE webhook_subscriptions SET state=$2,pause_reason=NULL,
      queue_generation=queue_generation+1,revision=revision+1,updated_at=clock_timestamp(),
      created_at=CASE WHEN $3 THEN clock_timestamp() ELSE created_at END WHERE plugin_installation_id=$1 RETURNING id`,
      [id,enabled?'active':'disabled',enabled]);
    for (const {id:hook} of rows) await cancelPending(client,hook);
  }

  private async updateRuntime(client:PoolClient,id:string,manifest:PluginManifest,enabled:boolean,actorId:string|null) {
    await resetPluginSchedule(client,id,manifest,enabled);
    for (const {kind,moduleKey,...cancelled} of await refreshRuntimeJobs(client,id,manifest,enabled)) await appendAudit(client,undefined,{
      action:'plugins.configure',actorId,via:'system',credentialId:null,ip:null,userAgent:'other',objectId:id,projectId:null,
      pluginKey:manifest.key,details:{method:'INTERNAL',route:'runtime/cancel/'+kind+'/'+moduleKey,...cancelled},
    });
  }

  private async eraseHooks(client:PoolClient,installation:string) {
    const {rows}=await client.query<{id:string}>('DELETE FROM webhook_subscriptions WHERE plugin_installation_id=$1 RETURNING id',[installation]);
    for (const {id} of rows) {
      await this.secrets.remove(client,webhookSecret(id));
      await this.secrets.remove(client,webhookSecret(id,true));
    }
  }

  async stageUpdate(client:PoolClient,job:Operation,credentials:Credentials) {
    const old=await this.installation(client,job.key);
    if (old?.id!==job.installation_id || !await this.accountActive(client,old.account_id)) throw conflict();
    const token=await insertApiToken(client,old.account_id,job.manifest.name,job.manifest.scopes,365,credentials.apiToken!);
    await client.query('UPDATE plugin_operations SET staged_token_id=$2 WHERE id=$1',[job.id,token.id]);
    return token.id;
  }

  async activate(tx:Transaction,job:Operation,credentials:Credentials) {
    const {client}=tx;
    const m=job.manifest;
    const old=await this.installation(client,job.key);
    if ((job.event==='installed' && old) || (job.event==='updated' && old?.id!==job.installation_id)) throw conflict();
    if (!job.rotation) await this.access.lockPermissionChanges(client);
    if (old && !await this.accountActive(client,old.account_id)) throw manualDisable();
    if (job.rotation) {
      await this.replaceToken(client,old!,job.staged_token_id!,true);
      return;
    }
    if (old) await migratePluginEntities(client,old.id,old.manifest,m);
    const actor=await this.hooks.loadActor(client,job.actor_id);
    if (!actor) throw conflict();
    await this.authorizeScope(actor,job.project_ids,client,true,!!m.events.length);
    if (job.environment!=='production' && !await this.access.can(actor,'plugins.manage',{},client)) throw conflict();
    const account=old?.account_id??(await insertServiceAccount(client,m.name)).id;
    const enabled=old?.enabled??true;
    const role=m.scopes.includes('project:admin')?'admin':m.scopes.includes('write')?'member':'viewer';
    for (const project of job.project_ids??[]) await this.roster.upsert(actor,project,account,role);
    const tokenId=job.staged_token_id??(await insertApiToken(client,account,m.name,m.scopes,365,credentials.apiToken!)).id;
    if (old) await this.replaceToken(client,old,tokenId,false);
    await this.eraseHooks(client,job.installation_id);
    await client.query(`INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id,project_ids,archive_id,environment)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (id) DO UPDATE SET manifest=excluded.manifest,
      archive_id=excluded.archive_id,error_code=NULL,previous_manifest=plugin_installations.manifest,
      previous_archive_id=plugin_installations.archive_id`,
      [job.installation_id,job.key,m,enabled,account,tokenId,job.project_ids,job.archive_id,job.environment]);
    await migratePluginSqlStorage(client,job.installation_id,m);
    if (m.kind==='remote') await this.updateRuntime(client,job.installation_id,m,enabled,job.actor_id);
    if (job.initial_update_source) {
      if (!await this.access.can(actor,'plugins.manage',{},client)) throw conflict();
      const {url,publicKey,enabled:updates}=job.initial_update_source;
      await client.query(`INSERT INTO plugin_update_sources(id,actor_id,url,public_key,enabled) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(id) DO UPDATE SET actor_id=excluded.actor_id,url=excluded.url,public_key=excluded.public_key,
          enabled=excluded.enabled,revision=plugin_update_sources.revision+1,next_check_at=clock_timestamp(),
          last_checked_at=NULL,error_code=NULL`,[job.installation_id,actor.id,url,publicKey,updates]);
      wakeWorkOnCommit(client,pluginReleaseWork);
    }
    if (m.kind==='remote' && m.events.length) {
      for (const project of job.project_ids??[null]) {
        await this.hooks.insertSubscription(client,randomUUID(),project,actor.id,account,{
          name:m.name,url:new URL('/events',m.baseUrl).href,events:m.events,tql:'',enabled,
        },credentials.sharedSecret,job.installation_id);
      }
    }
    if (old?.previous_archive_id && old.previous_archive_id!==job.archive_id)
      await client.query('DELETE FROM plugin_archives WHERE id=$1',[old.previous_archive_id]);
    if (!old) await this.secrets.put(client,signingRef(job.installation_id),credentials.sharedSecret);
  }

  private async replaceToken(client:PoolClient,old:Installation,tokenId:string,overlap:boolean) {
    const {rowCount}=await client.query(`SELECT 1 FROM api_tokens WHERE id=$1 AND owner_id=$2 AND
      expires_at>now() AND revoked_at IS NULL FOR SHARE`,[tokenId,old.account_id]);
    if (!rowCount) throw conflict();
    const revoke=[old.previous_token_id,overlap?null:old.token_id].filter(Boolean);
    await client.query('UPDATE api_tokens SET revoked_at=coalesce(revoked_at,now()) WHERE id=ANY($1::uuid[])',[revoke]);
    await client.query(`UPDATE plugin_installations SET token_id=$2,previous_token_id=$3,
      previous_token_until=CASE WHEN $3::uuid IS NOT NULL THEN now()+interval '1 day' END WHERE id=$1`,
      [old.id,tokenId,overlap?old.token_id:null]);
  }

  async startCompensation(client:PoolClient,job:Operation,code:string) {
    const old=await this.installation(client,job.key);
    if (old?.id===job.installation_id) await this.setEnabled(client,old.id,false,code);
    if (job.staged_token_id) await client.query('UPDATE api_tokens SET revoked_at=coalesce(revoked_at,now()) WHERE id=$1',[job.staged_token_id]);
    await client.query(`UPDATE plugin_operations SET phase='compensate',failures=0,error_code=$2,compensation_id=$3,
      available_at=now() WHERE id=$1`,[job.id,code,randomUUID()]);
  }

  async scheduleRotation() {
    const due=`
        SELECT p.id,p.key,p.token_id,config.actor_id FROM plugin_installations p
        JOIN api_tokens t ON t.id=p.token_id JOIN users u ON u.id=p.account_id
        JOIN LATERAL (SELECT actor_id FROM plugin_operations WHERE installation_id=p.id
          AND status='done' AND event IN ('installed','updated') AND NOT rotation ORDER BY sequence DESC LIMIT 1) config ON true
        WHERE u.active AND p.error_code IS NULL AND t.revoked_at IS NULL AND t.expires_at<=now()+interval '7 days'
        AND NOT EXISTS (SELECT 1 FROM plugin_operations o WHERE o.key=p.key AND o.status='pending')
        ORDER BY t.expires_at,p.id LIMIT 1`;
    if (!(await this.db.pool.query(due)).rowCount) return;
    await this.db.transaction(async tx=>{
      const {client}=tx;
      const {rows:[candidate]}=await client.query<{id:string;key:string;token_id:string;actor_id:string}>(due);
      if (!candidate) return;
      await lockKey(client,candidate.key);
      const old=await this.installation(client,candidate.key);
      if (old?.id!==candidate.id || old.token_id!==candidate.token_id || old.error_code ||
          !await this.accountActive(client,old.account_id) || await this.pendingConfiguration(client,candidate.key)) return;
      const sharedSecret=await this.secrets.read(client,signingRef(old.id));
      if (!sharedSecret) return;
      const id=randomUUID();
      await this.secrets.put(client,jobRef(id),JSON.stringify({sharedSecret,apiToken:'trk_'+secret()}));
      await this.enqueue(tx,id,'updated',old.id,old.manifest,candidate.actor_id,old.project_ids,old.archive_id,old.environment,true);
    });
  }
}
