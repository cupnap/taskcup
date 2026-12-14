import { Controller, Get, Inject, Injectable, Put, Req } from '@nestjs/common';
import { devopsRetentionSettingsSchema, type DevopsRetentionSettings } from '@taskcup/shared';
import { z } from 'zod';
import { AccessService, ApiError, Database, parse, Require, type ActorRequest } from '../../core';
import { ApiAdditionalResponse, ApiBody, ApiQuery, ApiResponse } from '../../core/api-schema';
import { Retention } from '../../core/retention';
import { requireLiveMutationToken } from '../../core/token-admission';

const empty = z.object({}).strict();

@Controller('admin/devops-retention')
@Require('devops.retention.manage')
export class DevopsRetentionController {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  @Get()
  @ApiResponse(devopsRetentionSettingsSchema)
  async settings(@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const {rows:[row]} = await this.db.pool.query<DevopsRetentionSettings>('SELECT version,days FROM devops_retention_settings');
    return row!;
  }

  @Put()
  @ApiResponse(devopsRetentionSettingsSchema)
  @ApiAdditionalResponse(409)
  update(@Req() {actor}:ActorRequest,@ApiBody(devopsRetentionSettingsSchema) input:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const {version,days} = parse(devopsRetentionSettingsSchema,input);
    return this.db.transaction(async ({client})=>{
      await this.access.lockPermissionChanges(client,'shared');
      if (!await this.access.can(actor,'devops.retention.manage',undefined,client))
        throw new ApiError(403,'FORBIDDEN','Permission denied');
      await requireLiveMutationToken(client,actor);
      const {rows:[saved]} = await client.query<DevopsRetentionSettings>(
        'UPDATE devops_retention_settings SET version=version+1,days=$2 WHERE version=$1 RETURNING version,days',[version,days],
      );
      if (!saved) throw new ApiError(409,'DEVOPS_RETENTION_STALE','Development retention settings changed. Reload before saving.');
      return saved;
    });
  }
}

@Injectable()
export class DevopsRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database) { super(); }

  purge() {
    return this.db.transaction(async ({client})=>{
      const {rows} = await client.query<{id:string;retired:boolean}>(`
        WITH expired AS MATERIALIZED (
          SELECT id,item IS NULL AS tombstone FROM devops_records
          WHERE retained_at<statement_timestamp()-(SELECT days FROM devops_retention_settings)*interval '1 day'
          ORDER BY retained_at,id LIMIT $1 FOR UPDATE SKIP LOCKED
        ), deleted AS (
          DELETE FROM devops_records d USING expired e WHERE d.id=e.id AND e.tombstone RETURNING d.id,false AS retired
        ), retired AS (
          UPDATE devops_records d SET item=NULL,last_updated=NULL,status=NULL,environment_type=NULL,signal_revision=NULL,
            discoverable=false,retained_at=statement_timestamp()
          FROM expired e WHERE d.id=e.id AND NOT e.tombstone RETURNING d.id,true AS retired
        )
        SELECT * FROM deleted UNION ALL SELECT * FROM retired
      `,[this.batchSize]);
      const retired = rows.filter(row=>row.retired).map(row=>row.id);
      if (retired.length) await client.query('DELETE FROM devops_issue_links WHERE record_id=ANY($1::uuid[])',[retired]);
      const emptyCounts = await client.query(`
        WITH empty AS MATERIALIZED (
          SELECT metric,project_id,issue_id FROM devops_issue_evidence WHERE total=0
          ORDER BY metric,project_id,issue_id LIMIT $1 FOR UPDATE SKIP LOCKED
        )
        DELETE FROM devops_issue_evidence e USING empty z
        WHERE (e.metric,e.project_id,e.issue_id)=(z.metric,z.project_id,z.issue_id)
      `,[this.batchSize]);
      return Math.max(rows.length,emptyCounts.rowCount ?? 0);
    });
  }
}
