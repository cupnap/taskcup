import {Controller, Get, Inject, Patch, Req} from '@nestjs/common';
import {mailQueueLimitsSchema, type MailQueueLimits} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {AccessService, ApiError, Database, Require, parse, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiQuery, ApiResponse} from '../../core/api-schema';
import {positiveSetting, requireLiveMutationToken} from '../../core/token-admission';

const empty = z.object({}).strict();
const fields = 'version,owner_in_flight AS "ownerInFlight",worker_batch AS "workerBatch",subscription_pending AS "subscriptionPending"';
type Connection = Pick<PoolClient,'query'>;

export async function initializeMailQueueLimits(client:Connection) {
  if ((await client.query('SELECT FROM mail_delivery_limits WHERE singleton')).rowCount) return;
  const defaults = mailQueueLimitsSchema.parse({version:1,
    ownerInFlight:positiveSetting('MAIL_NOTICE_OWNER_IN_FLIGHT',2),
    workerBatch:positiveSetting('MAIL_WORKER_BATCH',8),
    subscriptionPending:positiveSetting('FILTER_SUBSCRIPTION_PENDING_MAIL',32),
  });
  await client.query(`INSERT INTO mail_delivery_limits(owner_in_flight,worker_batch,subscription_pending)
    VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,[defaults.ownerInFlight,defaults.workerBatch,defaults.subscriptionPending]);
}

export async function mailQueueLimits(client:Connection) {
  const {rows:[limits]} = await client.query<MailQueueLimits>(`SELECT ${fields} FROM mail_delivery_limits WHERE singleton`);
  return limits!;
}

@Controller('admin/mail/queue/limits')
@Require('mail.admin')
export class MailQueueLimitsController {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  @Get()
  @ApiResponse(mailQueueLimitsSchema)
  get(@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return mailQueueLimits(this.db.pool);
  }

  @Patch()
  @ApiResponse(mailQueueLimitsSchema)
  @ApiAdditionalResponse(409)
  update(@Req() {actor}:ActorRequest,@ApiQuery(empty) query:unknown,@ApiBody(mailQueueLimitsSchema) body:unknown) {
    parse(empty,query);
    const limits = parse(mailQueueLimitsSchema,body);
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client,'shared');
      if (!await this.access.can(actor,'mail.admin',{},client,'write')) throw new ApiError(403,'FORBIDDEN','Permission denied');
      await this.access.verifyAdminAction(actor,'mail.admin',{client});
      await requireLiveMutationToken(client,actor);
      const {rows:[saved]} = await client.query<MailQueueLimits>(`UPDATE mail_delivery_limits SET version=version+1,
        owner_in_flight=$2,worker_batch=$3,subscription_pending=$4 WHERE singleton AND version=$1 RETURNING ${fields}`,
      [limits.version,limits.ownerInFlight,limits.workerBatch,limits.subscriptionPending]);
      if (!saved) throw new ApiError(409,'MAIL_QUEUE_LIMITS_CHANGED','The mail queue limits changed. Reload them and try again.');
      return saved;
    });
  }
}
