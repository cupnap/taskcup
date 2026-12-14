import {Controller,Get,Header,Inject,Injectable,Put,Req} from '@nestjs/common';
import {idSchema,zoomSettingsInputSchema,zoomSettingsSchema,type Actor,type ZoomSettings,type ZoomSettingsInput} from '@taskcup/shared';
import {z} from 'zod';
import type {PoolClient} from 'pg';
import {AccessService,ApiError,Database,parse,Require,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {requireLiveMutationToken} from '../../core/token-admission';
import {SecretStore} from '../secrets';

export const manageZoom='incidents.zoom.manage';
export const zoomSecret=(projectId:string)=>({namespace:'incidents.zoom',reference:projectId});
export const noIncidentQuery=z.object({}).strict();
export const zoomConflict=()=>new ApiError(409,'CONFLICT','The Zoom settings or meeting changed. Reload it before editing.');

const columns=`account_id AS "accountId",client_id AS "clientId",host,enabled,version,authorization_mode AS "authorizationMode",
  EXISTS(SELECT FROM integration_secrets s WHERE s.namespace='incidents.zoom' AND s.reference=project_id::text) AS "credentialConfigured"`;

@Injectable()
export class ZoomConfiguration {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(SecretStore) private readonly secrets:SecretStore,
  ) {}

  async read(projectId:string,client:Pick<PoolClient,'query'>=this.db.pool,lock=false) {
    const {rows:[row]}=await client.query<ZoomSettings>(
      `SELECT ${columns} FROM incident_zoom_settings WHERE project_id=$1 ${lock?'FOR SHARE':''}`,[projectId]);
    return row??null;
  }

  write(actor:Actor,projectId:string,data:ZoomSettingsInput) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      await this.access.lockPermissionChanges(client,'shared');
      await this.access.requireProject(actor,'incidents.manage',projectId,client,undefined,'write');
      // Serialize initial configuration as well as edits to an existing row.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['zoom.settings:'+projectId]);
      await requireLiveMutationToken(client,actor,projectId);
      const before=await this.read(projectId,client);
      if ((before?.version??0)!==data.version || data.version===2147483647) throw zoomConflict();
      const newDestination=!before || data.accountId!==before.accountId || data.clientId!==before.clientId || data.host!==before.host ||
        data.authorizationMode!==before.authorizationMode;
      if (newDestination && before) {
        const active=await client.query(`
          SELECT FROM incident_zoom_meetings WHERE project_id=$1 AND
          (state IN ('queued','cancelling','rescheduling','uncertain') OR
           (remote_id IS NOT NULL AND state IN ('scheduled','failed') AND
             coalesce(confirmed_at,starts_at)+duration*interval '1 minute'>statement_timestamp()))
          LIMIT 1`,[projectId]);
        if (active.rowCount) throw new ApiError(409,'ZOOM_ACTIVE_MEETINGS','Cancel active Zoom meetings before moving to a different account or host');
      }
      if ((newDestination || !before?.credentialConfigured) && !data.clientSecret)
        throw new ApiError(400,'INVALID_INPUT','Enter the Zoom client secret');
      if (!newDestination && before?.enabled===data.enabled && !data.clientSecret) return before;
      if (data.clientSecret) await this.secrets.put(client,zoomSecret(projectId),data.clientSecret);
      const {rows:[saved]}=await client.query<ZoomSettings>(`
        INSERT INTO incident_zoom_settings(project_id,account_id,client_id,host,enabled,authorization_mode)
        VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT(project_id) DO UPDATE SET account_id=excluded.account_id,client_id=excluded.client_id,host=excluded.host,
          enabled=excluded.enabled,authorization_mode=excluded.authorization_mode,version=incident_zoom_settings.version+1 RETURNING ${columns}`,
      [projectId,data.accountId,data.clientId,data.host,data.enabled,data.authorizationMode]);
      tx.publish({type:'incidents.zoom.settings',payload:{projectId,enabled:data.enabled}});
      return saved!;
    });
  }
}

@Controller('projects/:projectId/incidents/zoom')
@Require('incidents.manage','projectId')
export class ZoomSettingsController {
  constructor(@Inject(ZoomConfiguration) private readonly configuration:ZoomConfiguration) {}

  @Get() @Header('Cache-Control','no-store') @ApiResponse(z.object({settings:zoomSettingsSchema.nullable()}))
  async read(@ApiParam('projectId',idSchema) id:string,@ApiQuery(noIncidentQuery) query:unknown) {
    parse(noIncidentQuery,query);
    return {settings:await this.configuration.read(parse(idSchema,id))};
  }

  @Put() @Header('Cache-Control','no-store') @ApiResponse(zoomSettingsSchema) @ApiAdditionalResponse(409)
  write(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) id:string,
    @ApiBody(zoomSettingsInputSchema) body:unknown,@ApiQuery(noIncidentQuery) query:unknown) {
    parse(noIncidentQuery,query);
    return this.configuration.write(req.actor,parse(idSchema,id).toLowerCase(),parse(zoomSettingsInputSchema,body));
  }
}
