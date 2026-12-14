import {Controller,Get,Inject,Injectable,Put,Req} from '@nestjs/common';
import {automationRetentionSettingsSchema,type AutomationRetentionSettings} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService,ApiError,Database,parse,Require,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiQuery,ApiResponse} from '../../core/api-schema';
import {Retention} from '../../core/retention';
import {requireLiveMutationToken} from '../../core/token-admission';

const empty=z.object({}).strict();
export const purgeAutomationRunsSql=`
  WITH expired AS MATERIALIZED (
    SELECT id FROM automation_runs WHERE status<>'queued'
      AND coalesce(finished_at,created_at)<statement_timestamp()-(SELECT days FROM automation_retention_settings)*interval '1 day'
    ORDER BY coalesce(finished_at,created_at),id LIMIT $1 FOR UPDATE SKIP LOCKED
  )
  DELETE FROM automation_runs r USING expired e WHERE r.id=e.id`;

@Controller('admin/automation/retention')
@Require('automation.admin')
export class AutomationRetentionController {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  @Get()
  @ApiResponse(automationRetentionSettingsSchema)
  async settings(@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const {rows:[row]}=await this.db.pool.query<AutomationRetentionSettings>('SELECT version,days FROM automation_retention_settings');
    return row!;
  }

  @Put()
  @ApiResponse(automationRetentionSettingsSchema)
  @ApiAdditionalResponse(409)
  update(@Req() {actor}:ActorRequest,@ApiBody(automationRetentionSettingsSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const {version,days}=parse(automationRetentionSettingsSchema,body);
    return this.db.transaction(async tx=>{
      await this.access.lockPermissionChanges(tx.client,'shared');
      if (!await this.access.can(actor,'automation.admin',{},tx.client,'write')) throw new ApiError(403,'FORBIDDEN','Permission denied');
      await requireLiveMutationToken(tx.client,actor);
      const {rows:[saved]}=await tx.client.query<AutomationRetentionSettings>(
        'UPDATE automation_retention_settings SET version=version+1,days=$2 WHERE version=$1 RETURNING version,days',[version,days]);
      if (!saved) throw new ApiError(409,'AUTOMATION_RETENTION_STALE','Automation retention settings changed. Reload before saving.');
      tx.publish({type:'automation.retention.changed',payload:saved});
      return saved;
    });
  }
}

@Injectable()
export class AutomationRunRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database) {super();}

  async purge() {
    const {rowCount}=await this.db.pool.query(purgeAutomationRunsSql,[this.batchSize]);
    return rowCount;
  }
}
