import {Controller,Get,Header,Inject,Put,Req} from '@nestjs/common';
import {pluginKeySchema,pluginStorageQuotaSchema,type PluginStorageQuota} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError,Database,notFound,parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {ApiBody,ApiParam,ApiResponse} from '../../core/api-schema';
import {auditContext} from '../../core/audit';
import {requireLiveMutationToken} from '../../core/token-admission';

const defaults:PluginStorageQuota={bytes:1024*1024,sqlBytes:8*1024*1024,revision:0};

export async function readStorageQuota(client:Pick<PoolClient,'query'>,id:string) {
  const {rows:[quota]}=await client.query<PluginStorageQuota>(`
    SELECT bytes,sql_bytes AS "sqlBytes",revision FROM plugin_storage_quotas WHERE installation_id=$1`,[id]);
  return quota??defaults;
}

async function installation(client:Pick<PoolClient,'query'>,key:string,lock=false) {
  const {rows:[app]}=await client.query<{id:string;project_ids:string[]|null}>(
    `SELECT id,project_ids FROM plugin_installations WHERE key=$1 ${lock?'FOR UPDATE':''}`,[key]);
  if (!app) throw notFound();
  return app;
}

@Controller('admin/plugins')
@Require('plugins.manage')
export class PluginStorageQuotaAdmin {
  constructor(@Inject(Database) private readonly db:Database) {}

  @Get(':pluginKey/storage-quota') @UnscopedParams('pluginKey') @Header('Cache-Control','no-store')
  @ApiResponse(pluginStorageQuotaSchema)
  async read(@ApiParam('pluginKey',pluginKeySchema) raw:string) {
    const key=parse(pluginKeySchema,raw);
    return this.db.transaction(async ({client})=>{
      const app=await installation(client,key);
      return readStorageQuota(client,app.id);
    });
  }

  @Put(':pluginKey/storage-quota') @UnscopedParams('pluginKey') @ApiResponse(pluginStorageQuotaSchema)
  configure(@Req() req:ActorRequest,@ApiParam('pluginKey',pluginKeySchema) raw:string,@ApiBody(pluginStorageQuotaSchema) body:unknown) {
    const key=parse(pluginKeySchema,raw);
    const {bytes,sqlBytes,revision}=parse(pluginStorageQuotaSchema,body);
    return this.db.transaction(async ({client})=>{
      const app=await installation(client,key,true);
      await requireLiveMutationToken(client,req.actor);
      const old=await readStorageQuota(client,app.id);
      if (old.revision!==revision) throw new ApiError(409,'PLUGIN_STORAGE_CHANGED','Storage quotas changed. Reload them and try again');
      const audit=auditContext.getStore();
      if (audit) {
        audit.objectId=app.id;
        audit.projectId=app.project_ids?.length===1?app.project_ids[0]!:null;
      }
      const {rows:[quota]}=await client.query<PluginStorageQuota>(`
        INSERT INTO plugin_storage_quotas(installation_id,bytes,sql_bytes,revision) VALUES($1,$2,$3,1)
        ON CONFLICT (installation_id) DO UPDATE SET bytes=excluded.bytes,sql_bytes=excluded.sql_bytes,
          revision=plugin_storage_quotas.revision+1
        RETURNING bytes,sql_bytes AS "sqlBytes",revision`,[app.id,bytes,sqlBytes]);
      return quota;
    });
  }
}
