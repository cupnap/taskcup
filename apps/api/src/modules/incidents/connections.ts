import {Controller,Delete,Get,Header,HttpCode,Inject,Injectable,Patch,Post,Req} from '@nestjs/common';
import {taskcupPipeline,
  idSchema,incidentConnectionEditSchema,incidentConnectionInputSchema,incidentConnectionSchema,pageResultSchema,searchPageSchema,
  type Actor,type IncidentConnection,type IncidentConnectionEdit,type IncidentConnectionInput,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {AccessService,ApiError,Database,parse,Require,UnscopedParams,type ActorRequest,type Transaction} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {lockIssueConfiguration,lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {byName,queryPage} from '../../core/pagination';
import {outboundUrl} from '../../core/outbound-policy';
import {admittedAccount} from '../../core/selectable-people';
import {requireLiveMutationToken} from '../../core/token-admission';
import {SecretStore} from '../secrets';

const permission='incidents.manage';
const empty=z.object({}).strict();
const versionQuery=z.object({version:taskcupPipeline(taskcupPipeline(z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number)).pipe(incidentConnectionSchema.shape.version))}).strict();
export const missingIncidentResource=()=>new ApiError(404,'NOT_FOUND','Resource not found');
export const incidentSigningSecret=(id:string)=>({namespace:'incidents.signing',reference:id});
export const sentryApiSecret=(id:string)=>({namespace:'incidents.sentry-api',reference:id});
const connectionFields=`c.id,c.name,c.provider,c.project_id AS "projectId",c.actor_id AS "actorId",c.type_id AS "typeId",
  c.resolved_status_id AS "resolvedStatusId",c.reopened_status_id AS "reopenedStatusId",c.enabled,c.version,
  c.delivery_revision AS "deliveryRevision",
  c.sentry_rule AS "sentryRule",
  EXISTS(SELECT FROM integration_secrets s WHERE s.namespace='incidents.signing' AND s.reference=c.id::text) AS "signingConfigured",
  CASE WHEN c.sentry_organization IS NOT NULL AND
    EXISTS(SELECT FROM integration_secrets s WHERE s.namespace='incidents.sentry-api' AND s.reference=c.id::text)
    THEN jsonb_build_object('baseUrl',c.sentry_base_url,'organization',c.sentry_organization,'credentialConfigured',true,
      'reconnectRequired',c.sentry_reconnect_required)
  END AS "sentrySync"`;
export type StoredIncidentConnection=IncidentConnection & {projectId:string;deliveryRevision:number};
type Connection=Pick<PoolClient,'query'>;

function view({projectId:_projectId,deliveryRevision:_deliveryRevision,...rest}:StoredIncidentConnection):IncidentConnection {
  return rest;
}

@Injectable()
export class IncidentConnections {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(SecretStore) private readonly secrets:SecretStore,
  ) {}

  async read(client:Connection,id:string,projectId?:string,lock?:'FOR UPDATE OF c'|'FOR SHARE OF c') {
    const {rows:[row]}=await client.query<StoredIncidentConnection>(
      `SELECT ${connectionFields} FROM incident_connections c WHERE c.id=$1 AND ($2::uuid IS NULL OR c.project_id=$2) ${lock??''}`,
      [id,projectId??null]);
    if (!row) throw missingIncidentResource();
    return row;
  }

  list(projectId:string,input:unknown) {
    const page=parse(searchPageSchema,input);
    return queryPage<StoredIncidentConnection>(this.db,{
      sql:`SELECT ${connectionFields} FROM incident_connections c
        WHERE c.project_id=$1 AND ($2::text IS NULL OR strpos(lower(c.name),lower($2))>0)`,
      values:[projectId,page.q],
      cursorContext:`incidents.connections:${projectId}:${page.q??''}`,
    },page,byName).then(result=>({...result,items:result.items.map(view)}));
  }

  async actor(client:Connection,actorId:string|null,projectId:string,lock=false):Promise<Actor> {
    const {rows:[row]}=await client.query<{id:string}>(`
      SELECT u.id FROM users u WHERE u.id=$1 AND u.service_account AND ${admittedAccount('u')}
      AND service_account_in_project(u.id,$2)
      AND NOT EXISTS(SELECT FROM plugin_installations p WHERE p.account_id=u.id)
      ${lock?'FOR SHARE OF u':''}`,[actorId,projectId]);
    if (!row) throw missingIncidentResource();
    return {id:row.id,sysadmin:false,sessionId:''};
  }

  private async validate(client:Connection,projectId:string,data:Pick<IncidentConnection,'actorId'|'typeId'|'resolvedStatusId'|'reopenedStatusId'>) {
    const actor=await this.actor(client,data.actorId,projectId,true);
    if (!await this.access.can(actor,'issue.create',{projectId},client,'write'))
      throw new ApiError(400,'INCIDENT_ACTOR_ACCESS','The service account needs permission to create issues in this project');
    const statuses=[data.resolvedStatusId,data.reopenedStatusId].filter((id):id is string=>!!id);
    if (statuses.length===2 && statuses[0]===statuses[1])
      throw new ApiError(400,'INVALID_INPUT','Choose different statuses for resolution and reopening');
    if (!(await client.query('SELECT 1 FROM issue_types WHERE id=$1 AND project_id=$2 AND available AND NOT subtask',[data.typeId,projectId])).rowCount ||
      (await client.query('SELECT id FROM issue_statuses WHERE id=ANY($1::uuid[]) AND project_id=$2',[statuses,projectId])).rowCount!==statuses.length)
      throw missingIncidentResource();
  }

  private async authorize(tx:Transaction,actor:Actor,projectId:string) {
    await lockIssueConfiguration(tx.client);
    await lockProjectIssueConfiguration(tx.client,projectId);
    await this.access.lockPermissionChanges(tx.client,'shared');
    await this.access.requireProject(actor,permission,projectId,tx.client,undefined,'write');
  }

  private async saveSentry(client:PoolClient,id:string,provider:IncidentConnection['provider'],
    value:NonNullable<IncidentConnectionEdit['sentrySync']>|null,
    statuses:Pick<IncidentConnection,'resolvedStatusId'|'reopenedStatusId'>) {
    if (provider!=='sentry') throw new ApiError(400,'INVALID_INPUT','Sentry status synchronization requires a Sentry connection');
    if (!value) {
      await this.secrets.remove(client,sentryApiSecret(id));
      return;
    }
    if (!statuses.resolvedStatusId || !statuses.reopenedStatusId)
      throw new ApiError(400,'INVALID_INPUT','Select statuses for resolving and reopening issues in Sentry');
    const target=outboundUrl(value.baseUrl);
    if (target.protocol!=='https:' || target.search || target.hash)
      throw new ApiError(400,'INVALID_INPUT','Enter a Sentry HTTPS base URL without a query or fragment');
    const baseUrl=target.href.replace(/\/+$/,'');
    const {rows:[settings]}=await client.query<{sentry_base_url:string|null;sentry_organization:string|null;hasRecords:boolean}>(`
      SELECT sentry_base_url,sentry_organization,
        EXISTS(SELECT FROM incident_records r WHERE r.connection_id=$1) AS "hasRecords"
      FROM incident_connections WHERE id=$1`,[id]);
    const changed=settings?.sentry_base_url!==baseUrl || settings?.sentry_organization!==value.organization;
    if (changed && settings?.sentry_base_url && settings.hasRecords)
      throw new ApiError(409,'SENTRY_DESTINATION_LOCKED','Create a separate Sentry connection to synchronize another organization');
    if (!value.apiToken && (changed || !await this.secrets.read(client,sentryApiSecret(id))))
      throw new ApiError(400,'INVALID_INPUT','Enter the Sentry API token');
    if (changed) await client.query('UPDATE incident_connections SET sentry_base_url=$2,sentry_organization=$3 WHERE id=$1',
      [id,baseUrl,value.organization]);
    if (value.apiToken) {
      await this.secrets.put(client,sentryApiSecret(id),value.apiToken);
      await client.query('UPDATE incident_connections SET sentry_reconnect_required=false WHERE id=$1',[id]);
    }
  }

  create(actor:Actor,projectId:string,data:IncidentConnectionInput) {
    return this.db.transaction(async tx=>{
      await this.authorize(tx,actor,projectId);
      const {client}=tx;
      if (data.sentryRule && data.provider!=='sentry') throw new ApiError(400,'INVALID_INPUT','Choose a Sentry connection for this rule');
      const resolvedStatusId=data.resolvedStatusId?.toLowerCase()??null;
      const reopenedStatusId=data.reopenedStatusId?.toLowerCase()??null;
      await this.validate(client,projectId,{...data,resolvedStatusId,reopenedStatusId});
      await requireLiveMutationToken(client,actor,projectId);
      const {rows:[row]}=await client.query<{id:string}>(`
        INSERT INTO incident_connections(project_id,name,provider,actor_id,type_id,resolved_status_id,reopened_status_id,sentry_rule)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [projectId,data.name,data.provider,data.actorId,data.typeId,resolvedStatusId,reopenedStatusId,data.sentryRule??null]);
      const id=row!.id;
      await this.secrets.put(client,incidentSigningSecret(id),data.signingSecret);
      if (data.sentrySync) await this.saveSentry(client,id,data.provider,data.sentrySync,{resolvedStatusId,reopenedStatusId});
      tx.publish({type:'incidents.connection.changed',payload:{projectId,connectionId:id,operation:'created'}});
      return view(await this.read(client,id,projectId));
    });
  }

  edit(actor:Actor,projectId:string,id:string,data:IncidentConnectionEdit) {
    return this.db.transaction(async tx=>{
      await this.authorize(tx,actor,projectId);
      const {client}=tx;
      const before=await this.read(client,id,projectId,'FOR UPDATE OF c');
      if (data.sentryRule && before.provider!=='sentry') throw new ApiError(400,'INVALID_INPUT','Choose a Sentry connection for this rule');
      await requireLiveMutationToken(client,actor,projectId);
      if (before.version!==data.version || before.version===2147483647)
        throw new ApiError(409,'CONFLICT','The incident connection has changed');
      const state={...before,...data,
        resolvedStatusId:data.resolvedStatusId===undefined?before.resolvedStatusId:data.resolvedStatusId?.toLowerCase()??null,
        reopenedStatusId:data.reopenedStatusId===undefined?before.reopenedStatusId:data.reopenedStatusId?.toLowerCase()??null,
      };
      if (state.enabled || data.actorId || data.typeId || data.resolvedStatusId!==undefined || data.reopenedStatusId!==undefined)
        await this.validate(client,projectId,state);
      const deliveryFields=['enabled','actorId','typeId','resolvedStatusId','reopenedStatusId'] as const;
      const deliveryChanged=deliveryFields.some(key=>state[key]!==before[key]) ||
        data.signingSecret!==undefined || data.sentrySync!==undefined || data.sentryRule!==undefined;
      if (state.name===before.name && !deliveryChanged) return view(before);
      await client.query(`UPDATE incident_connections SET name=$2,actor_id=$3,type_id=$4,resolved_status_id=$5,
        reopened_status_id=$6,enabled=$7,version=version+1,delivery_revision=delivery_revision+$8,sentry_rule=$9 WHERE id=$1`,
      [id,state.name,state.actorId,state.typeId,state.resolvedStatusId,state.reopenedStatusId,state.enabled,
        Number(deliveryChanged),state.sentryRule]);
      if (data.signingSecret!==undefined && data.signingSecret!==await this.secrets.read(client,incidentSigningSecret(id))) {
        await this.secrets.put(client,incidentSigningSecret(id),data.signingSecret);
      }
      if (data.sentrySync!==undefined) await this.saveSentry(client,id,before.provider,data.sentrySync,state);
      if (data.sentrySync!==null && before.sentrySync && (!state.resolvedStatusId || !state.reopenedStatusId))
        throw new ApiError(400,'INVALID_INPUT','Select statuses for resolving and reopening issues in Sentry');
      tx.publish({type:'incidents.connection.changed',payload:{projectId,connectionId:before.id,operation:'updated'}});
      return view(await this.read(client,id,projectId));
    });
  }

  remove(actor:Actor,projectId:string,id:string,version:number) {
    return this.db.transaction(async tx=>{
      await this.authorize(tx,actor,projectId);
      const {client}=tx;
      const before=await this.read(client,id,projectId,'FOR UPDATE OF c');
      await requireLiveMutationToken(client,actor,projectId);
      if (before.version!==version) throw new ApiError(409,'CONFLICT','The incident connection has changed');
      await client.query('DELETE FROM incident_connections WHERE id=$1',[id]);
      await this.secrets.remove(client,incidentSigningSecret(id));
      await this.secrets.remove(client,sentryApiSecret(id));
      tx.publish({type:'incidents.connection.changed',payload:{projectId,connectionId:before.id,operation:'deleted'}});
    });
  }
}

@Controller('projects/:projectId/incidents/connections')
@Require(permission,'projectId')
export class IncidentConnectionsController {
  constructor(@Inject(IncidentConnections) private readonly connections:IncidentConnections) {}

  @Get() @Header('Cache-Control','no-store') @ApiResponse(pageResultSchema(incidentConnectionSchema))
  list(@ApiParam('projectId',idSchema) project:string,@ApiQuery(searchPageSchema) page:unknown) {
    return this.connections.list(parse(idSchema,project).toLowerCase(),page);
  }

  @Post() @Header('Cache-Control','no-store') @ApiResponse(incidentConnectionSchema)
  create(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:string,@ApiBody(incidentConnectionInputSchema) body:unknown,
    @ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.connections.create(req.actor,parse(idSchema,project).toLowerCase(),parse(incidentConnectionInputSchema,body));
  }

  @Patch(':incidentConnectionId') @UnscopedParams('incidentConnectionId')
  @Header('Cache-Control','no-store') @ApiResponse(incidentConnectionSchema) @ApiAdditionalResponse(409)
  edit(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:string,
    @ApiParam('incidentConnectionId',idSchema) id:string,@ApiBody(incidentConnectionEditSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.connections.edit(req.actor,parse(idSchema,project).toLowerCase(),parse(idSchema,id).toLowerCase(),parse(incidentConnectionEditSchema,body));
  }

  @Delete(':incidentConnectionId') @UnscopedParams('incidentConnectionId') @HttpCode(204) @ApiAdditionalResponse(409)
  remove(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) project:string,
    @ApiParam('incidentConnectionId',idSchema) id:string,@ApiQuery(versionQuery) query:unknown) {
    return this.connections.remove(req.actor,parse(idSchema,project).toLowerCase(),parse(idSchema,id).toLowerCase(),parse(versionQuery,query).version);
  }
}
