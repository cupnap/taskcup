import {Controller, Get, Inject, Patch, Req} from '@nestjs/common';
import {filterSubscriptionSettingsSchema, type FilterSubscriptionSettings} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {AccessService, ApiError, Database, Require, parse, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiQuery, ApiResponse, ApiSecurity} from '../../core/api-schema';
import {requireLiveMutationToken} from '../../core/token-admission';

type Connection = Pick<PoolClient,'query'>;
const empty = z.object({}).strict();
const select = 'version,min_interval_minutes AS "minIntervalMinutes",max_per_owner AS "maxPerOwner"';

export async function filterSubscriptionSettings(client:Connection, lock = false) {
  const {rows:[settings]} = await client.query<FilterSubscriptionSettings>(
    `SELECT ${select} FROM query_filter_subscription_settings WHERE singleton ${lock?'FOR SHARE':''}`);
  return settings!;
}

@Require('query.subscriptions.admin')
@ApiSecurity({cookieAuth:[]},{bearerAuth:[]})
@Controller('admin/filter-subscriptions')
export class FilterSubscriptionSettingsController {
  constructor(@Inject(Database) private readonly db:Database, @Inject(AccessService) private readonly access:AccessService) {}

  @Get()
  @ApiResponse(filterSubscriptionSettingsSchema)
  get(@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return filterSubscriptionSettings(this.db.pool);
  }

  @Patch()
  @ApiResponse(filterSubscriptionSettingsSchema)
  @ApiAdditionalResponse(409)
  update(@Req() {actor}:ActorRequest, @ApiQuery(empty) query:unknown, @ApiBody(filterSubscriptionSettingsSchema) body:unknown) {
    parse(empty,query);
    const settings = parse(filterSubscriptionSettingsSchema,body);
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client,'shared');
      if (!await this.access.can(actor,'query.subscriptions.admin',{},client,'write'))
        throw new ApiError(403,'FORBIDDEN','Permission denied');
      await this.access.verifyAdminAction(actor,'query.subscriptions.admin',{client});
      await requireLiveMutationToken(client,actor);
      const {rows:[updated]} = await client.query<FilterSubscriptionSettings>(`UPDATE query_filter_subscription_settings
        SET version=version+1,min_interval_minutes=$2,max_per_owner=$3 WHERE singleton AND version=$1 RETURNING ${select}`,
      [settings.version,settings.minIntervalMinutes,settings.maxPerOwner]);
      if (!updated) throw new ApiError(409,'FILTER_SUBSCRIPTION_SETTINGS_CHANGED','The settings have changed. Reload them and try again.');
      return updated;
    });
  }
}
