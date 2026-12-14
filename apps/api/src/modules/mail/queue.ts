import { Controller, Get, HttpCode, Inject, Post, Req } from '@nestjs/common';
import {taskcupNumber,
  idSchema, mailQueueItemSchema, mailQueuePageSchema, mailQueueRetrySchema, mailQueueStatusSchema, pageResultSchema,
  type MailQueueItem, type MailQueueStatus,
} from '@taskcup/shared';
import { z } from 'zod';
import { AccessService, ApiError, Database, parse, Require, UnscopedParams, wakeWorkOnCommit, type ActorRequest } from '../../core';
import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { queryPage } from '../../core/pagination';
import { mailDeliveryWork } from './delivery-claims';
import { MailSettings } from './settings';

const empty = z.object({}).strict();
const retryResult = z.object({retried: taskcupNumber().int().nonnegative()});

function mailQueueFailure(paused: string) {
  return `(d.state IN ('failed','uncertain') OR (d.state='retry' AND d.last_error IS NOT NULL) OR
    (d.state IN ('queued','retry') AND ${paused} AND d.available_at<=statement_timestamp()))`;
}

@Controller('admin/mail/queue')
@Require('mail.admin')
export class MailQueueController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(MailSettings) private readonly settings: MailSettings,
  ) {}

  @Get()
  @ApiResponse(pageResultSchema(mailQueueItemSchema))
  async list(@Req() req: ActorRequest, @ApiQuery(mailQueuePageSchema) query: unknown) {
    const page = parse(mailQueuePageSchema, query);
    const visible = this.access.visibleIssues(req.actor);
    const state = page.state === 'errors' ? undefined : page.state;
    const filter = page.state === 'errors' ? 'AND ' + mailQueueFailure('(SELECT permanent_failures>0 FROM mail_smtp WHERE singleton)') :
      state ? 'AND d.state=$' + (visible.values.length + 1) : '';
    const result = await queryPage<Omit<MailQueueItem,'createdAt'> & {createdAt:Date}>(this.db, {
      sql: `SELECT d.id,coalesce(d.test_to,d.recipient_at_attempt,u.email) AS recipient,p.key||'-'||i.number AS "issueKey",
        CASE WHEN d.test_to IS NOT NULL THEN 'test' WHEN d.verify_address THEN 'verification'
             WHEN d.digest THEN 'digest' ELSE 'notification' END AS kind,
        d.state,d.attempts,d.last_error AS "lastError",d.created_at AS "createdAt"
        FROM mail_delivery d JOIN users u ON u.id=d.user_id
        LEFT JOIN (${visible.sql}) i ON i.id=d.issue_id LEFT JOIN projects p ON p.id=i.project_id
        WHERE d.security_kind IS NULL ${filter}`,
      values: [...visible.values, ...(state ? [state] : [])],
    }, page, {keys:[{column:'createdAt',direction:'desc'}],id:{column:'id',direction:'desc'}});
    return {...result, items:result.items.map(item => ({...item, createdAt:item.createdAt.toISOString()}))};
  }

  @Get('status')
  @ApiResponse(mailQueueStatusSchema)
  async status(@ApiQuery(empty) query: unknown): Promise<MailQueueStatus> {
    parse(empty,query);
    const {rows:[row]} = await this.db.pool.query<Omit<MailQueueStatus,'retryAt'> & {retryAt:Date|null}>(`
      SELECT (SELECT count(*)::int FROM mail_delivery d
        WHERE d.security_kind IS NULL AND ${mailQueueFailure('s.permanent_failures>0')}) AS failed,
        s.last_error AS "smtpError",s.retry_after AS "retryAt"
      FROM (VALUES(true)) singleton(id) LEFT JOIN mail_smtp s ON s.singleton=singleton.id`);
    return {...row!, retryAt:row!.retryAt?.toISOString() ?? null};
  }

  @Post('retry')
  @HttpCode(200)
  @ApiResponse(retryResult)
  retryAll(@ApiBody(mailQueueRetrySchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.retryJobs(null,parse(mailQueueRetrySchema,body ?? {}).allowDuplicate);
  }

  @Post(':mailDeliveryId/retry')
  @UnscopedParams('mailDeliveryId')
  @HttpCode(200)
  @ApiResponse(retryResult)
  retryOne(@ApiParam('mailDeliveryId',idSchema) id: string, @ApiBody(mailQueueRetrySchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.retryJobs(parse(idSchema,id),parse(mailQueueRetrySchema,body ?? {}).allowDuplicate);
  }

  private retryJobs(id: string|null, allowDuplicate: boolean) {
    return this.db.transaction(async ({client}) => {
      await this.settings.ensureEnabled(client);
      if (id) {
        const {rows:[job]} = await client.query<{state: MailQueueItem['state']}>(
          'SELECT state FROM mail_delivery WHERE id=$1 AND security_kind IS NULL FOR UPDATE',[id]);
        if (!job) throw new ApiError(404,'NOT_FOUND','Mail delivery not found');
        if (job.state === 'uncertain' && !allowDuplicate)
          throw new ApiError(409,'MAIL_DUPLICATE_RISK','The server may have already accepted this message');
        if (!['uncertain','failed','retry'].includes(job.state))
          throw new ApiError(409,'MAIL_NOT_RETRYABLE','This delivery cannot be retried');
      }
      const {rowCount} = await client.query(`
        UPDATE mail_delivery SET state='retry',available_at=clock_timestamp(),completed_at=NULL,
          lease_id=NULL,lease_until=NULL,last_error=NULL,retry_requested_at=statement_timestamp()
        WHERE security_kind IS NULL AND (state IN ('failed','retry') OR (state='uncertain' AND $1))
          ${id ? 'AND id=$2' : ''}`, id ? [allowDuplicate,id] : [allowDuplicate]);
      if (rowCount) {
        await client.query(`UPDATE mail_smtp SET retry_after=least(retry_after,statement_timestamp())
          WHERE retry_after>statement_timestamp()`);
        wakeWorkOnCommit(client,mailDeliveryWork);
      }
      return {retried:rowCount ?? 0};
    });
  }
}
