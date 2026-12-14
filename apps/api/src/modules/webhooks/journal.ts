import { Inject, Injectable } from '@nestjs/common';
import { type Actor, type WebhookAttempt, type WebhookDelivery, type WebhookDeliveryDetail, webhookDeliveryListSchema } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import type { z } from 'zod';
import { AccessService, ApiError, Database, wakeWorkOnCommit } from '../../core';
import { queryPage } from '../../core/pagination';
import { webhookDeliveryWork } from './claim';
import { journalFilter, journalReaders, type JournalReaders, journalReplayTargets, readableAttempt } from './journal-access';
import { requireMutable, type WebhookScope, WebhookSubscriptions } from './subscriptions';

type Connection = Pick<PoolClient,'query'>;
type DeliveryQuery = z.output<typeof webhookDeliveryListSchema>;
const columns = `d.id,d.event_id AS "eventId",d.event_type AS "eventType",d.event_at AS "eventAt",d.status,
  d.created_at AS "createdAt",d.started_at AS "startedAt",d.finished_at AS "finishedAt",d.available_at AS "availableAt",
  d.attempt_count AS "attemptCount",d.response_code AS "responseCode",d.error_code AS "errorCode",d.replay_of AS "replayOf"`;
const order = { keys:[{ column:'createdAt',direction:'desc' }], id:{ column:'id',direction:'desc' } } as const;
const missingDelivery = () => new ApiError(404,'NOT_FOUND','Webhook delivery not found');

@Injectable()
export class WebhookJournal {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(WebhookSubscriptions) private readonly subscriptions: WebhookSubscriptions,
  ) {}

  private async subscription(actor: Actor, scope: WebhookScope, id: string, db: Connection, write = false) {
    await this.subscriptions.authorize(actor,scope,db,write);
    const subscription = await this.subscriptions.subscription(db,scope,id,write);
    if (write) requireMutable(subscription);
    if (!subscription.oauthManaged && subscription.state === 'paused' && subscription.pauseReason === 'actor_access' &&
      (actor.id === subscription.ownerId || await this.access.can(actor,'webhook.manage',{},db,'read'))) {
      return {subscription, readers:[actor] as JournalReaders};
    }
    const delivery = await this.subscriptions.resolveDeliveryActor(db,scope,subscription.ownerId,subscription.actorId,subscription.oauthManaged ? id : undefined);
    return {subscription,readers:journalReaders(actor,delivery.actor)};
  }

  async list(actor: Actor, scope: WebhookScope, id: string, page: DeliveryQuery) {
    const {readers} = await this.subscription(actor,scope,id,this.db.pool);
    const values: unknown[] = [id];
    const conditions = ['d.subscription_id=$1'];
    for (const [operator,value] of [
      ['d.created_at >=',page.from],['d.created_at <=',page.to],['d.status =',page.status],
    ] as const) if (value !== undefined) conditions.push(operator+' $'+values.push(value));
    conditions.push(await journalFilter(this.access,readers,values,this.db.pool));
    return queryPage<WebhookDelivery>(this.db,{
      sql:`SELECT ${columns} FROM webhook_deliveries d WHERE ${conditions.join(' AND ')}`,values,
    },page,order);
  }

  private async find(id: string, deliveryId: string, readers: JournalReaders, client: Connection, sharedLock = false) {
    const values: unknown[] = [id,deliveryId];
    const {rows:[delivery]} = await client.query<WebhookDelivery>(
      `SELECT ${columns} FROM webhook_deliveries d WHERE d.subscription_id=$1 AND d.id=$2
        AND ${await journalFilter(this.access,readers,values,client)}${sharedLock ? ' FOR SHARE OF d' : ''}`, values,
    );
    if (!delivery) throw missingDelivery();
    return delivery;
  }

  detail(actor: Actor, scope: WebhookScope, id: string, deliveryId: string): Promise<WebhookDeliveryDetail> {
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const {readers,subscription} = await this.subscription(actor,scope,id,client);
      if (!readers) throw missingDelivery();
      const delivery = await this.find(id,deliveryId,readers,client);
      const {rows} = await client.query<WebhookAttempt>(
        `SELECT number,started_at AS "startedAt",finished_at AS "finishedAt",
          CASE WHEN finished_at IS NOT NULL THEN greatest(0,trunc(extract(epoch FROM finished_at-started_at)*1000))::float8 END AS "durationMs",
          jsonb_strip_nulls(jsonb_build_object('content-type',request_headers->'content-type','user-agent',request_headers->'user-agent',
            'x-taskcup-event-id',request_headers->'x-taskcup-event-id','x-taskcup-event-type',request_headers->'x-taskcup-event-type')) AS "requestHeaders",
          request_body AS "requestBody",response_code AS "responseCode",response_body AS "responseBody",error_code AS "errorCode"
          FROM webhook_attempts WHERE delivery_id=$1 ORDER BY number`, [deliveryId],
      );
      const attempts: WebhookAttempt[] = [];
      for (const row of rows) attempts.push(await readableAttempt(client,this.access,readers,row,deliveryId,subscription.transport));
      return {delivery,attempts};
    });
  }

  test(actor: Actor, scope: WebhookScope, id: string) {
    return this.db.transaction(async ({client}) => {
      const {subscription,readers} = await this.subscription(actor,scope,id,client,true);
      if (!subscription.enabled || !readers)
        throw new ApiError(409,'WEBHOOK_NOT_ACTIVE','Enable this webhook before sending a test event');
      const {rows:[delivery]} = await client.query<WebhookDelivery>(
        `INSERT INTO webhook_deliveries AS d (subscription_id,event_id,event_type,event_at,project_id,actor_id,targets,queue_generation)
         SELECT id,gen_random_uuid(),'webhook.test',clock_timestamp(),project_id,$2,'[]'::jsonb,queue_generation
         FROM webhook_subscriptions WHERE id=$1 RETURNING ${columns}`, [id,actor.id],
      );
      wakeWorkOnCommit(client, webhookDeliveryWork);
      return delivery!;
    });
  }

  retry(actor: Actor, scope: WebhookScope, id: string, deliveryId: string) {
    return this.db.transaction(async ({client}) => {
      const {subscription,readers} = await this.subscription(actor,scope,id,client,true);
      if (!readers) throw missingDelivery();
      const source = await this.find(id,deliveryId,readers,client,true);
      if (!subscription.enabled)
        throw new ApiError(409,'WEBHOOK_NOT_ACTIVE','Enable this webhook before retrying a delivery');
      if (!source.finishedAt)
        throw new ApiError(409,'WEBHOOK_DELIVERY_PENDING','This delivery is still scheduled');
      const params: unknown[] = [source.id];
      const targets = journalReplayTargets(this.access,readers,params);
      const {rows:[delivery]} = await client.query<WebhookDelivery>(
        `INSERT INTO webhook_deliveries AS d
           (subscription_id,event_id,event_type,event_at,project_id,actor_id,targets,issue_ids,source_xid,queue_generation,replay_of)
         SELECT o.subscription_id,o.event_id,o.event_type,o.event_at,o.project_id,o.actor_id,
           coalesce(readable.objects,o.targets),coalesce(readable.ids,o.issue_ids),o.source_xid,s.queue_generation,o.id
         FROM webhook_deliveries o JOIN webhook_subscriptions s ON s.id=o.subscription_id
         ${targets} WHERE o.id=$1 AND (cardinality(o.issue_ids)=0 OR readable.objects IS NOT NULL)
         ON CONFLICT (subscription_id,event_id,replay_of) WHERE replay_of IS NOT NULL AND status IN ('pending','running','retry')
         DO NOTHING RETURNING ${columns}`, params,
      );
      if (delivery) {
        wakeWorkOnCommit(client, webhookDeliveryWork);
        return delivery;
      }
      const {rows:[previous]} = await client.query<WebhookDelivery>(
        `SELECT ${columns} FROM webhook_deliveries d WHERE d.subscription_id=$1 AND d.event_id=$2 AND d.replay_of=$3
         AND d.status IN ('pending','running','retry')`,
        [id,source.eventId,source.id],
      );
      if (!previous) throw missingDelivery();
      return previous;
    });
  }
}
