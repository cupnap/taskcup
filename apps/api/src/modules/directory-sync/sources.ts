import {Controller,Delete,Get,HttpCode,Inject,Post,Put,Req} from '@nestjs/common';
import {DatabaseError,type PoolClient} from 'pg';
import {z} from 'zod';
import {directorySyncRunSchema,directorySyncSourceInputSchema,directorySyncSourceSchema,idSchema,pageResultSchema,pageSchema,
  directorySyncConflictDecisionSchema,directorySyncConflictSchema,directorySyncResourceSchema,directorySyncLdapChangeSchema,searchPageSchema,
  type DirectorySyncConflict,
  type Actor,type DirectorySyncRun,type DirectorySyncSettings,type DirectorySyncSource} from '@taskcup/shared';
import {AccessService,ApiError,Database,parse,Require,UnscopedParams,type ActorRequest,type Transaction} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {byName,queryPage} from '../../core/pagination';
import {SecretStore} from '../secrets';
import {requireLiveAccountActor} from '../users';
import {missingDirectoryItem,nameConflict} from './groups';
import {findConflictCandidate,localConflictGroup,localConflictUser,matchesConflictGroup,matchesConflictUser} from './conflict-candidates';
import {DirectoryRecords} from './records';
import type {LdapChange} from './connectors';

const sourceFields = 's.id,s.name,s.provider,s.config,s.enabled,s.service_account_id AS "serviceAccountId"';
export const sourceSettings = sourceFields+',s.revision';
const sourcePublic = `${sourceFields},s.interval_minutes AS "intervalMinutes",
  s.max_deactivation_percent AS "maxDeactivationPercent",EXISTS(SELECT FROM integration_secrets k
    WHERE k.namespace='directory-sync' AND k.reference=s.id::text) AS "credentialConfigured"`;
export const runPublic = `id,source_id AS "sourceId",kind,status,started_at AS "startedAt",finished_at AS "finishedAt",requested_at AS "requestedAt",
  created,updated,deactivated,conflicts,reason`;
export type StoredSource = DirectorySyncSettings & {id:string;name:string;enabled:boolean;revision:number};
export const sourceSecret = (id:string) => ({namespace:'directory-sync',reference:id});
export const passwordSecret = (id:string) => ({namespace:'directory-sync-password',reference:id});
export type QueuedChange = LdapChange | {operation:'password-reset';externalId:string};

export async function requestSync(tx:Transaction,sourceId:string,revision:number,change?:QueuedChange) {
  const {rows:[run]} = await tx.client.query<DirectorySyncRun>(`INSERT INTO directory_sync_runs(source_id,source_revision,ldap_change,kind)
    VALUES($1,$2,$3,$4) ON CONFLICT(source_id) WHERE status IN ('queued','running') DO NOTHING RETURNING ${runPublic}`,[sourceId,revision,change??null,change?'ldap-write':'sync']);
  if (run) {
    tx.publish({type:'directory-sync.requested',payload:{sourceId,runId:run.id}});
    return run;
  }
  if (change) throw new ApiError(409,'DIRECTORY_SYNC_BUSY','Wait for the current directory operation to finish');
  const existing = await tx.client.query<DirectorySyncRun>(`SELECT ${runPublic} FROM directory_sync_runs WHERE source_id=$1
    AND status IN ('queued','running')`,[sourceId]);
  if (!existing.rows[0]) throw new ApiError(409,'CONFLICT','Try scheduling the synchronization again');
  return existing.rows[0];
}

function credentialDestination(settings:DirectorySyncSettings) {
  switch (settings.provider) {
    case 'scim': return '';
    case 'ldap': return JSON.stringify([settings.config.url,settings.config.bindDn]);
    case 'crowd': return JSON.stringify([settings.config.url,settings.config.application]);
    case 'google': return JSON.stringify([settings.config.apiUrl,settings.config.tokenUrl,settings.config.clientEmail,settings.config.delegatedAdmin]);
  }
}

async function lockedSource(client:PoolClient,id:string) {
  const {rows:[source]} = await client.query<StoredSource>(`SELECT ${sourceSettings} FROM directory_sync_sources s WHERE s.id=$1 FOR UPDATE`,[id]);
  if (!source) throw missingDirectoryItem();
  return source;
}

const resourceKind = z.enum(['users','groups']);
const activeRuns = `SELECT FROM directory_sync_runs WHERE source_id=$1 AND status IN ('queued','running')`;
const conflictRelations = `directory_sync_conflicts c JOIN directory_sync_runs r ON r.id=c.run_id
  JOIN directory_sync_sources s ON s.id=c.source_id`;
const currentConflict = `r.status='succeeded' AND r.source_revision=s.revision AND NOT EXISTS (
  SELECT FROM directory_sync_runs later WHERE later.source_id=c.source_id AND later.kind='sync' AND later.status='succeeded'
    AND (later.requested_at,later.id)>(r.requested_at,r.id)
)`;
const unboundConflict = `CASE c.kind WHEN 'user' THEN NOT EXISTS(
  SELECT FROM directory_sync_users d WHERE d.source_id=c.source_id AND d.external_id=c.external_id
) ELSE NOT EXISTS(
  SELECT FROM directory_sync_groups d WHERE d.source_id=c.source_id AND d.external_id=c.external_id
) END`;
const conflictCandidate = `CASE WHEN NOT (${unboundConflict}) THEN NULL
  WHEN c.kind='user' THEN (SELECT jsonb_build_object('id',u.id,'name',u.name) FROM users u
    WHERE u.id=c.candidate_id AND ${localConflictUser} AND ${matchesConflictUser('c.label')})
  ELSE (SELECT jsonb_build_object('id',g.id,'name',g.name) FROM permission_groups g
    WHERE g.id=c.candidate_id AND ${localConflictGroup} AND ${matchesConflictGroup('c.label')}) END`;

async function externalReference(client:PoolClient,sourceId:string,id:string,kind:'User'|'Group') {
  const query = kind==='User'
    ? `SELECT d.external_id FROM directory_sync_users d JOIN users u ON u.id=d.user_id
      WHERE d.source_id=$1 AND d.user_id=$2 AND d.removed_at IS NULL AND u.deleted_at IS NULL AND u.deletion_at IS NULL`
    : 'SELECT external_id FROM directory_sync_groups WHERE source_id=$1 AND group_id=$2';
  const {rows:[found]} = await client.query<{external_id:string|null}>(query,[sourceId,id]);
  if (!found?.external_id) throw missingDirectoryItem();
  return found.external_id;
}

@Controller('directory-sync/sources')
@Require('directory-sync.manage')
export class DirectorySourcesController {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(SecretStore) private readonly secrets:SecretStore,@Inject(DirectoryRecords) private readonly records:DirectoryRecords) {}

  @Get() @ApiResponse(pageResultSchema(directorySyncSourceSchema))
  list(@ApiQuery(pageSchema) query:unknown) {
    return queryPage<DirectorySyncSource>(this.db,{sql:`SELECT ${sourcePublic} FROM directory_sync_sources s`,values:[]},
      parse(pageSchema,query),byName);
  }

  @Post() @ApiResponse(directorySyncSourceSchema)
  create(@Req() req:ActorRequest,@ApiBody(directorySyncSourceInputSchema) input:unknown) {
    return this.save(req.actor,input);
  }

  @Put(':sourceId') @UnscopedParams('sourceId') @ApiResponse(directorySyncSourceSchema)
  update(@Req() req:ActorRequest,@ApiParam('sourceId',idSchema) id:string,@ApiBody(directorySyncSourceInputSchema) input:unknown) {
    return this.save(req.actor,input,parse(idSchema,id));
  }

  @Delete(':sourceId') @UnscopedParams('sourceId') @HttpCode(204)
  remove(@Req() req:ActorRequest,@ApiParam('sourceId',idSchema) id:string) {
    parse(idSchema,id);
    return this.db.transaction(async tx=>{
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      await requireLiveAccountActor(client,this.access,req.actor,'directory-sync.manage');
      await lockedSource(client,id);
      if ((await client.query(`SELECT FROM directory_sync_users WHERE source_id=$1 UNION ALL
        SELECT FROM directory_sync_groups WHERE source_id=$1 LIMIT 1`,[id])).rowCount)
        throw new ApiError(409,'DIRECTORY_SOURCE_IN_USE','Disable a source with provisioned resources instead');
      await this.secrets.remove(client,sourceSecret(id));
      await client.query('DELETE FROM directory_sync_sources WHERE id=$1',[id]);
      tx.publish({type:'directory-sync.source.changed',payload:{sourceId:id,operation:'deleted'}});
    });
  }

  @Post(':sourceId/sync') @UnscopedParams('sourceId') @HttpCode(202) @ApiResponse(directorySyncRunSchema)
  trigger(@Req() req:ActorRequest,@ApiParam('sourceId',idSchema) id:string) {
    parse(idSchema,id);
    return this.db.transaction(async tx=>{
      await requireLiveAccountActor(tx.client,this.access,req.actor,'directory-sync.manage');
      const source = await lockedSource(tx.client,id);
      if (!source.enabled || source.provider==='scim') throw new ApiError(409,'DIRECTORY_SYNC_UNAVAILABLE','This source cannot be synchronized on demand');
      return requestSync(tx,id,source.revision);
    });
  }

  @Get(':sourceId/resources/:directoryKind') @UnscopedParams('sourceId','directoryKind')
  @ApiResponse(pageResultSchema(directorySyncResourceSchema))
  async resources(@ApiParam('sourceId',idSchema) value:string,@ApiParam('directoryKind',resourceKind) kind:string,
    @ApiQuery(searchPageSchema) query:unknown) {
    const id = parse(idSchema,value);
    const filter = parse(searchPageSchema,query);
    const category = parse(resourceKind,kind);
    if (!(await this.db.pool.query('SELECT FROM directory_sync_sources WHERE id=$1',[id])).rowCount) throw missingDirectoryItem();
    const rows = category==='users'
      ? `SELECT u.id,u.name,u.email,u.active FROM directory_sync_users d JOIN users u ON u.id=d.user_id
        WHERE d.source_id=$1 AND d.removed_at IS NULL AND u.deleted_at IS NULL AND u.deletion_at IS NULL`
      : `SELECT g.id,g.name FROM directory_sync_groups d JOIN permission_groups g ON g.id=d.group_id WHERE d.source_id=$1`;
    return queryPage(this.db,{sql:`SELECT * FROM (${rows}) r WHERE $2::text IS NULL OR strpos(lower(name),lower($2))>0`,
      values:[id,filter.q],cursorContext:'directory-sync-resources/'+id+'/'+category+'/'+(filter.q??'')},filter,byName);
  }

  @Post(':sourceId/ldap-write') @UnscopedParams('sourceId') @HttpCode(202) @ApiResponse(directorySyncRunSchema)
  write(@Req() req:ActorRequest,@ApiParam('sourceId',idSchema) value:string,@ApiBody(directorySyncLdapChangeSchema) input:unknown) {
    const sourceId = parse(idSchema,value);
    const change = parse(directorySyncLdapChangeSchema,input);
    return this.db.transaction(async tx=>{
      const {client} = tx;
      await requireLiveAccountActor(client,this.access,req.actor,'directory-sync.manage');
      const source = await lockedSource(client,sourceId);
      if (!source.enabled || source.provider!=='ldap' || source.config.mode!=='read-write')
        throw new ApiError(409,'DIRECTORY_READ_ONLY','This directory cannot write to LDAP');
      if (change.operation==='user-create') return requestSync(tx,sourceId,source.revision,change);
      if (change.operation==='group-create') {
        const {initialMember,...fields} = change;
        const member = initialMember && {type:initialMember.type,
          externalId:await externalReference(client,sourceId,initialMember.id,initialMember.type)};
        return requestSync(tx,sourceId,source.revision,{...fields,initialMember:member});
      }
      const {id,...fields} = change;
      const groupOperation = fields.operation==='group-update' || fields.operation==='group-delete' || fields.operation==='group-member';
      const externalId = await externalReference(client,sourceId,id,groupOperation?'Group':'User');
      if (fields.operation==='password-reset') {
        const run = await requestSync(tx,sourceId,source.revision,{operation:fields.operation,externalId});
        await this.secrets.put(client,passwordSecret(run.id),fields.password);
        return run;
      }
      if (fields.operation==='group-member') {
        const memberId = await externalReference(client,sourceId,fields.memberId,fields.memberType);
        return requestSync(tx,sourceId,source.revision,{...fields,externalId,memberId});
      }
      return requestSync(tx,sourceId,source.revision,{...fields,externalId});
    });
  }

  @Get(':sourceId/runs') @UnscopedParams('sourceId') @ApiResponse(pageResultSchema(directorySyncRunSchema))
  async runs(@ApiParam('sourceId',idSchema) id:string,@ApiQuery(pageSchema) query:unknown) {
    parse(idSchema,id);
    const page = parse(pageSchema,query);
    if (!(await this.db.pool.query('SELECT FROM directory_sync_sources WHERE id=$1',[id])).rowCount) throw missingDirectoryItem();
    return queryPage<DirectorySyncRun>(this.db,{sql:`SELECT ${runPublic} FROM directory_sync_runs WHERE source_id=$1`,values:[id],cursorContext:'directory-sync-runs/'+id},
      page,{keys:[{column:'requestedAt',direction:'desc'}],id:{column:'id'}});
  }

  @Get(':sourceId/runs/:runId/conflicts') @UnscopedParams('sourceId','runId')
  @ApiResponse(pageResultSchema(directorySyncConflictSchema))
  async conflicts(@ApiParam('sourceId',idSchema) sourceId:string,@ApiParam('runId',idSchema) runId:string,
    @ApiQuery(pageSchema) query:unknown) {
    const source = parse(idSchema,sourceId);
    const run = parse(idSchema,runId);
    const page = parse(pageSchema,query);
    if (!(await this.db.pool.query('SELECT FROM directory_sync_runs WHERE source_id=$1 AND id=$2',[source,run])).rowCount)
      throw missingDirectoryItem();
    return queryPage<DirectorySyncConflict>(this.db,{
      sql:`SELECT c.id,c.kind,c.label,c.resolution,${conflictCandidate} AS candidate,
        (${currentConflict} AND NOT EXISTS(${activeRuns})) AS actionable
        FROM ${conflictRelations} WHERE c.source_id=$1 AND c.run_id=$2`,
      values:[source,run],cursorContext:'directory-sync-conflicts/'+source+'/'+run,
    },page,{keys:[],id:{column:'id'}});
  }

  @Put(':sourceId/conflicts/:conflictId') @UnscopedParams('sourceId','conflictId')
  @ApiResponse(directorySyncConflictSchema) @ApiAdditionalResponse(409)
  resolveConflict(@Req() req:ActorRequest,@ApiParam('sourceId',idSchema) sourceId:string,
    @ApiParam('conflictId',idSchema) conflictId:string,@ApiBody(directorySyncConflictDecisionSchema) input:unknown) {
    const source = parse(idSchema,sourceId);
    const id = parse(idSchema,conflictId);
    const decision = parse(directorySyncConflictDecisionSchema,input);
    return this.db.transaction(async ({client})=>{
      await requireLiveAccountActor(client,this.access,req.actor,'directory-sync.manage');
      await lockedSource(client,source);
      const {rows:[conflict]} = await client.query<Pick<DirectorySyncConflict,'id'|'kind'|'label'> &
        {candidate_id:string|null;current:boolean;unbound:boolean}>(`
        SELECT c.id,c.kind,c.label,c.candidate_id,(${currentConflict}) AS current,(${unboundConflict}) AS unbound
        FROM ${conflictRelations} WHERE c.source_id=$1 AND c.id=$2 FOR UPDATE OF c`,[source,id]);
      if (!conflict) throw missingDirectoryItem();
      if ((await client.query(activeRuns,[source])).rowCount)
        throw new ApiError(409,'DIRECTORY_SYNC_BUSY','Wait for the current directory operation to finish');
      if (!conflict.current)
        throw new ApiError(409,'DIRECTORY_CONFLICT_STALE','Review conflicts from the latest completed synchronization');
      const candidate = conflict.candidate_id && conflict.unbound
        ? await findConflictCandidate(client,conflict.kind,conflict.candidate_id,true,conflict.label) ?? null : null;
      if (decision.resolution==='link' && candidate?.id!==decision.candidateId.toLowerCase())
        throw new ApiError(409,'DIRECTORY_CONFLICT_CANDIDATE','The proposed local record is no longer available for linking');
      await client.query('UPDATE directory_sync_conflicts SET resolution=$2 WHERE id=$1',[id,decision.resolution]);
      return {id,kind:conflict.kind,label:conflict.label,candidate,resolution:decision.resolution,actionable:true};
    });
  }

  private async save(actor:Actor,input:unknown,id?:string) {
    const options = parse(directorySyncSourceInputSchema,input);
    const {name,provider,config,enabled,intervalMinutes,maxDeactivationPercent} = options;
    const allowedKeys = new Set(['name','provider','config','enabled','intervalMinutes','maxDeactivationPercent',provider==='scim'?'serviceAccountId':'secret']);
    if (Object.keys(input as object).some(key=>!allowedKeys.has(key)))
      throw new ApiError(400,'INVALID_INPUT','Unexpected directory source setting');
    const account = provider==='scim' ? options.serviceAccountId : null;
    const secret = provider==='scim' ? undefined : options.secret;
    return this.db.transaction(async tx=>{
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      await requireLiveAccountActor(client,this.access,actor,'directory-sync.manage');
      const previous = id ? await lockedSource(client,id) : null;
      if (previous && previous.provider!==provider)
        throw new ApiError(409,'DIRECTORY_PROVIDER_IMMUTABLE','A source cannot change its provider type');
      if (account && !(await client.query(`SELECT FROM users u WHERE id=$1 AND active AND service_account
        AND NOT EXISTS(SELECT FROM plugin_installations WHERE account_id=u.id) FOR SHARE`,[account])).rowCount)
        throw new ApiError(404,'NOT_FOUND','Service account not found');
      const configured = provider!=='scim' && !!id && (await this.secrets.metadata(client,sourceSecret(id))).configured;
      if (configured && previous && !secret && credentialDestination(previous)!==credentialDestination(options))
        throw new ApiError(400,'DIRECTORY_CREDENTIAL_REQUIRED','Enter a credential for the new directory destination');
      if (provider!=='scim' && enabled && !secret && !configured)
        throw new ApiError(400,'DIRECTORY_CREDENTIAL_REQUIRED','A credential is required to enable this source');
      let sourceId: string;
      try {
        const {rows:[row]} = await client.query<{id:string}>(id
          ? `UPDATE directory_sync_sources SET name=$1,provider=$2,config=$3,enabled=$4,service_account_id=$5,
               interval_minutes=$6,max_deactivation_percent=$7,revision=revision+1,
               next_sync_at=statement_timestamp()+$6::int*interval '1 minute' WHERE id=$8 RETURNING id`
          : `INSERT INTO directory_sync_sources(name,provider,config,enabled,service_account_id,interval_minutes,max_deactivation_percent,next_sync_at)
               VALUES($1,$2,$3,$4,$5,$6,$7,statement_timestamp()+$6::int*interval '1 minute') RETURNING id`,
        [name,provider,config,enabled,account,intervalMinutes,maxDeactivationPercent,...(id ? [id] : [])]);
        sourceId = row!.id;
      } catch (error) {
        if (error instanceof DatabaseError && error.code==='23505') throw nameConflict();
        throw error;
      }
      if (id && (await client.query(`SELECT FROM directory_sync_runs WHERE source_id=$1 AND ldap_change IS NOT NULL
        AND status='running' AND lease_until>statement_timestamp()`,[id])).rowCount)
        throw new ApiError(409,'DIRECTORY_SYNC_BUSY','Wait for the current LDAP write to finish');
      if (id) {
        const {rows} = await client.query<{projectId:string}>(`WITH cancelled AS (
          UPDATE directory_sync_runs SET status='cancelled',finished_at=statement_timestamp(),reason='configuration-changed',
            ldap_change=NULL,phase=NULL,apply_cursor=0,lease=NULL,lease_until=NULL
          WHERE source_id=$1 AND status IN ('queued','running') RETURNING id,affected_projects
        ), cleared AS (
          DELETE FROM directory_sync_stage WHERE run_id IN (SELECT id FROM cancelled)
        ), forgotten AS (
          DELETE FROM integration_secrets WHERE namespace='directory-sync-password' AND reference IN (SELECT id::text FROM cancelled)
        )
        SELECT DISTINCT unnest(affected_projects) AS "projectId" FROM cancelled`,[id]);
        if (rows.length) await this.records.reportOrphans(tx,rows.map(row=>row.projectId),id);
      }
      if (secret) await this.secrets.put(client,sourceSecret(sourceId),secret);
      tx.publish({type:'directory-sync.source.changed',payload:{sourceId,operation:id?'updated':'created'}});
      const {rows:[current]} = await client.query<DirectorySyncSource>(`SELECT ${sourcePublic} FROM directory_sync_sources s WHERE id=$1`,[sourceId]);
      return current!;
    });
  }
}
