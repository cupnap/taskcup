import { Controller, Delete, Get, HttpCode, Inject, Module, Param, Patch, Post, Req } from '@nestjs/common';
import {
  idSchema, pageResultSchema, pageSchema, pluginEnvironmentSchema, pluginInstallationSchema, pluginInstallSchema, pluginKeySchema, pluginManifestSchema,
  pluginOperationSchema, pluginPreviewSchema, pluginRemoveSchema, pluginRollbackSchema, pluginToggleSchema,
} from '@taskcup/shared';
import { parse, Require, UnscopedParams, type ActorRequest } from '../../core';
import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { queryPage } from '../../core/pagination';
import { featureModule as MembersModule } from '../members';
import { featureModule as MailModule } from '../mail';
import { SecretsModule } from '../secrets';
import { featureModule as WebhooksModule } from '../webhooks';
import { missingPlugin, operationColumns, PluginService } from './service';
import { PluginArchiveRetention, PluginArchiveUpload, PluginAssets } from './archives';
import { PluginFrames } from './frames';
import { PluginUiInvocations } from './ui-invocations';
import { PluginStorage } from './storage';
import { InstallVerifier } from './install-proof';
import { PluginWorker } from './worker';
import { PluginRequestAdmin, PluginRequestNotices, PluginRequestUser } from './requests';
import { PluginRuntimeAdmin, PluginTriggers } from './runtime';
import { PluginRuntimeRetention, PluginRuntimeWorker } from './runtime-worker';
import { PluginReleaseAdmin, PluginReleaseWorker } from './releases';
import { PluginEntities } from './entities';
import { PluginObjects } from './objects';
import { PluginSqlStorage } from './sql-store';
import { PluginSqlRoleRepair } from './sql-roles';
import { PluginStorageQuotaAdmin } from './storage-quota';

const catalogPage=pageSchema.extend({
  key:pluginKeySchema.optional(),applicationKey:pluginKeySchema.optional(),environment:pluginEnvironmentSchema.optional(),
});

@Controller('admin/plugins')
@Require('plugins.configure')
class PluginAdmin {
  constructor(@Inject(PluginService) private readonly plugins:PluginService) {}
  @ApiResponse(pageResultSchema(pluginInstallationSchema))
  @Get() async list(@Req() req:ActorRequest,@ApiQuery(catalogPage) query:unknown) {
    const {key,applicationKey,environment,...page}=parse(catalogPage,query);
    const scope=await this.plugins.adminFilter(req.actor);
    const n=scope.values.length;
    const values=[...scope.values,key??null,applicationKey??null,environment??null];
    return queryPage(this.plugins.db,{
      sql:`SELECT p.id,p.key,p.environment,p.manifest,p.enabled,p.previous_manifest AS "previousManifest",p.account_id AS "accountId",
        CASE WHEN cardinality(p.project_ids)=1 THEN p.project_ids[1] END AS "projectId",
        CASE WHEN p.project_ids IS NOT NULL THEN (SELECT coalesce(jsonb_agg(jsonb_build_object('id',pr.id,'key',pr.key)
          ORDER BY pr.key),'[]') FROM projects pr WHERE pr.id=ANY(p.project_ids)) END AS projects,
        CASE WHEN NOT u.active THEN 'PLUGIN_ACCOUNT_DISABLED'
          WHEN p.error_code IS NOT NULL THEN p.error_code
          WHEN p.enabled AND (t.id IS NULL OR t.revoked_at IS NOT NULL OR t.expires_at<=now()) THEN 'PLUGIN_TOKEN_UNAVAILABLE'
        END AS "errorCode" FROM plugin_installations p JOIN users u ON u.id=p.account_id
        LEFT JOIN api_tokens t ON t.id=p.token_id WHERE ${scope.sql}
        AND ($${n+1}::text IS NULL OR p.key=$${n+1})
        AND ($${n+2}::text IS NULL OR p.manifest->>'key'=$${n+2})
        AND ($${n+3}::text IS NULL OR p.environment=$${n+3})`,
      values,cursorContext:JSON.stringify(['plugin-deployments',scope.sql,values]),
    },page,{keys:[{column:'key'}],id:{column:'id'}});
  }
  @ApiResponse(pluginManifestSchema)
  @Post('preview') preview(@ApiBody(pluginPreviewSchema) body:unknown) {
    return this.plugins.preview(parse(pluginPreviewSchema,body));
  }
  @ApiResponse(pluginOperationSchema)
  @Post(':pluginKey/rollback') @HttpCode(202) @UnscopedParams('pluginKey')
  rollback(@Req() req:ActorRequest,@ApiParam('pluginKey',pluginKeySchema) key:string,@ApiBody(pluginRollbackSchema) body:unknown) {
    return this.plugins.rollback(req.actor,parse(pluginKeySchema,key),parse(pluginRollbackSchema,body).expectedVersion);
  }
  @ApiResponse(pluginOperationSchema)
  @Post() @HttpCode(202) install(@Req() req:ActorRequest,@ApiBody(pluginInstallSchema) body:unknown) {
    return this.plugins.submit(req.actor,parse(pluginInstallSchema,body));
  }
  @ApiResponse(pluginOperationSchema)
  @Patch(':pluginKey') @HttpCode(202) @UnscopedParams('pluginKey')
  toggle(@Req() req:ActorRequest,@Param('pluginKey') key:string,@ApiBody(pluginToggleSchema) body:unknown) {
    const input=parse(pluginToggleSchema,body);
    return this.plugins.change(req.actor,parse(pluginKeySchema,key),input.enabled?'enabled':'disabled',input.expectedVersion);
  }
  @ApiResponse(pluginOperationSchema)
  @Delete(':pluginKey') @HttpCode(202) @UnscopedParams('pluginKey')
  remove(@Req() req:ActorRequest,@Param('pluginKey') key:string,@ApiBody(pluginRemoveSchema) body:unknown) {
    const input=parse(pluginRemoveSchema,body);
    return this.plugins.change(req.actor,parse(pluginKeySchema,key),'uninstalled',input.expectedVersion);
  }
  @ApiResponse(pageResultSchema(pluginOperationSchema))
  @Get('operations') async journal(@Req() req:ActorRequest,@ApiQuery(pageSchema) query:unknown) {
    const scope=await this.plugins.adminFilter(req.actor);
    return queryPage(this.plugins.db,{sql:`SELECT ${operationColumns} FROM plugin_operations p WHERE ${scope.sql}`,values:scope.values},
      parse(pageSchema,query),{keys:[{column:'createdAt',direction:'desc'}],id:{column:'id'}});
  }
  @ApiResponse(pluginOperationSchema)
  @Get('operations/:operationId') @UnscopedParams('operationId')
  async operation(@Req() req:ActorRequest,@Param('operationId') id:string) {
    const scope=await this.plugins.adminFilter(req.actor);
    const {rows:[row]}=await this.plugins.db.pool.query(
      `SELECT ${operationColumns} FROM plugin_operations p WHERE ${scope.sql} AND id=$${scope.values.length+1}`,
      [...scope.values,parse(idSchema,id)]);
    if (!row) throw missingPlugin();
    return row;
  }
}
@Module({imports:[MembersModule,SecretsModule,WebhooksModule,MailModule],
  controllers:[InstallVerifier,PluginStorage,PluginEntities,PluginObjects,PluginSqlStorage,PluginStorageQuotaAdmin,
    PluginFrames,PluginUiInvocations,PluginRequestAdmin,PluginRequestUser,PluginRuntimeAdmin,PluginTriggers,
    PluginReleaseAdmin,PluginAdmin,PluginArchiveUpload,PluginAssets],
  providers:[PluginService,PluginWorker,PluginSqlRoleRepair,PluginArchiveRetention,PluginRuntimeWorker,PluginRuntimeRetention,PluginReleaseWorker,PluginRequestNotices]})
export class featureModule {}
