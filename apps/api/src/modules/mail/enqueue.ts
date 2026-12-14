import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { defaultNotificationPreferences, type DeliveredEvent, type MailPreferences, type NotificationKind } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { AccessService, Database, EventBus } from '../../core';
import {cascadeIssueDeletions} from '../../core/issue-event-projection';
import { bulkNotificationDeliveries, notificationDeliveries, notificationGroupMs, notificationTargetsBatch, type NotificationDeliveryChange } from '../notifications';
import {
  pendingBulkSources, publishBulkMail, stageBulkMail, type RoutedMail, type RoutedRecipient, type Source,
} from './bulk-enqueue';
import { appendDigestItems, type DigestAppend } from './digest';
import { enqueueSecurityNotice } from './security';
import {MailWorker} from './worker';

export interface MailItem extends NotificationDeliveryChange {
  projectId: string;
  issueId?: string;
  sprintId?: string;
  versionId?: string;
  at: string;
  actorId?: string;
  writerXid?: string;
  worklogId?: string;
  worklogRemoved?: true;
  worklogRestriction?: string|null;
}

type Preference = Pick<MailPreferences, 'digest' | 'timing'> & {
  id: string; zone: string; events: Record<NotificationKind, boolean>; muteOwnActions: boolean;
};
type Projection = Awaited<ReturnType<typeof bulkNotificationDeliveries>>[number];
type Notification = Projection & {sourceId: string};

export const mailEnqueueBatchSize = 32;
const bulkProjectionBatchSize = 50;

@Injectable()
export class MailEnqueue implements OnModuleInit, OnModuleDestroy {
  private unsubscribe?: () => void;
  private unsubscribeSecurity?: () => void;
  private unsubscribeBulk?: () => void;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(MailWorker) private readonly worker: MailWorker,
  ) {}

  onModuleInit() {
    this.unsubscribe = this.bus.subscribe((event, signal) => this.enqueue(event, signal), {
      mode: 'durable', name: 'mail.enqueue',
      batch: {size: mailEnqueueBatchSize, handle: (events, signal) => this.enqueueBatch(events, signal)},
    });
    this.unsubscribeSecurity = this.bus.subscribe((event,signal) => this.enqueueSecurity(event,signal), {
      mode:'durable',name:'mail.enqueue.security',
      types:['access-requests.invited','mfa.security.notice','mail.verification.requested','security-verification.delivery.requested'],
    });
    this.unsubscribeBulk = this.bus.subscribe((event,signal) => this.enqueueBulk(event,signal), {
      mode:'durable',name:'mail.enqueue.bulk',types:['bulk.completed'],
    });
  }

  onModuleDestroy() {
    this.unsubscribe?.();
    this.unsubscribeSecurity?.();
    this.unsubscribeBulk?.();
  }

  private async enqueueSecurity(event:DeliveredEvent,signal:AbortSignal) {
    if (event.type === 'access-requests.invited' && event.payload.deliveryIds) {
      signal.throwIfAborted();
      const {rowCount} = await this.db.pool.query(`UPDATE mail_delivery SET available_at=clock_timestamp()
        WHERE id=ANY($1::uuid[]) AND state='queued' AND available_at='infinity' AND security_kind='invitation'`,
        [event.payload.deliveryIds]);
      if (rowCount) this.worker.wake();
      return;
    }
    if (event.type === 'mfa.security.notice') {
      signal.throwIfAborted();
      if (await enqueueSecurityNotice(this.db.pool,event)) this.worker.wake();
      return;
    }
    if (event.type === 'mail.verification.requested' || event.type === 'security-verification.delivery.requested') {
      signal.throwIfAborted();
      const {rowCount} = await this.db.pool.query(`UPDATE mail_delivery SET available_at=clock_timestamp()
        WHERE id=$1 AND state='queued' AND available_at='infinity'
          AND (verify_address OR security_kind IS NOT NULL)`, [event.payload.id]);
      if (rowCount) this.worker.wake();
    }
  }

  private async enqueueBulk(event:DeliveredEvent,signal:AbortSignal) {
    if (event.type!=='bulk.completed' || !event.payload.notify) return;
    const eventIds = await this.enabled() ? await this.stageBulk(event,signal) : null;
    signal.throwIfAborted();
    const {wake,discarded} = await this.db.transaction(async ({client}) => {
      const published = await publishBulkMail(client,event.id,eventIds);
      // Earlier images could leave summaries held after committing their receipts.
      const released = eventIds!==null && published.live && await releaseSummary(client,event.id);
      signal.throwIfAborted();
      return {wake:published.wake || released,discarded:published.discarded};
    });
    if (discarded) Logger.warn({event:'mail_bulk_projections_expired',discarded}, MailEnqueue.name);
    if (wake) this.worker.wake();
  }

  private async stageBulk(event:Extract<DeliveredEvent,{type:'bulk.completed'}>,signal:AbortSignal) {
    const projected = (await bulkNotificationDeliveries(this.db.pool,event))
      .filter(({event}) => event.type !== 'workflow.approval.required');
    for (let start=0; start<projected.length; start+=bulkProjectionBatchSize) {
      signal.throwIfAborted();
      const portion = projected.slice(start,start+bulkProjectionBatchSize);
      await this.db.transaction(async ({client}) => {
        const sources = await pendingBulkSources(client,event.id,
          portion.map(({event,writerXid}) => ({id:event.id,writerXid})));
        const routed = await this.route(client,portion,sources,signal);
        await stageBulkMail(client,event.id,sources,routed);
        signal.throwIfAborted();
      });
    }
    return [...new Set(projected.map(({event}) => event.id))];
  }

  private async enabled() {
    return !!(await this.db.pool.query(
      'SELECT 1 FROM mail_smtp WHERE EXISTS (SELECT 1 FROM mail_preferences WHERE enabled)',
    )).rowCount;
  }

  enqueue(event: DeliveredEvent, signal?: AbortSignal) {
    return this.enqueueBatch([event], signal);
  }

  async enqueueBatch(events: readonly DeliveredEvent[], signal?: AbortSignal) {
    const pending: Notification[] = [];
    let enabled: boolean | undefined;
    for (const event of events) {
      signal?.throwIfAborted();
      if (event.type === 'bulk.completed') continue;
      const direct = this.directAdmission(event);
      if (direct) {
        await this.enqueueNotifications(pending.splice(0), signal);
        signal?.throwIfAborted();
        if ((await direct()).rowCount) this.worker.wake();
        continue;
      }
      const deliveries = notificationDeliveries(event).filter(delivery => delivery.type !== 'workflow.approval.required');
      if (!deliveries.length || !(enabled ??= await this.enabled())) continue;
      const projected = event.type === 'issue.deleted' ? await cascadeIssueDeletions(this.db.pool,event) : deliveries;
      if (projected.length > 1) {
        // A cascade is summarized in one held batch per recipient.
        await this.enqueueNotifications(pending.splice(0), signal);
        await this.enqueueProjections(event.id,projected.map(event => ({event,writerXid:null})),signal);
        continue;
      }
      for (const delivery of projected) {
        pending.push({event: delivery, writerXid: null, sourceId: event.id});
        if (pending.length === mailEnqueueBatchSize) await this.enqueueNotifications(pending.splice(0), signal);
      }
    }
    await this.enqueueNotifications(pending, signal);
  }

  private directAdmission(event: DeliveredEvent) {
    if (event.type === 'issue-ops.share.requested') {
      return () => this.db.pool.query(`UPDATE mail_delivery d SET available_at=clock_timestamp()
        FROM issue_ops_mail_shares s WHERE s.delivery_id=d.id AND d.id=ANY($1::uuid[])
          AND d.state='queued' AND d.available_at='infinity'`, [event.payload.deliveryIds]);
    }
    if (event.type === 'mail.test.requested') {
      return () => this.db.pool.query(`UPDATE mail_delivery SET available_at=clock_timestamp()
        WHERE id=$1 AND state='queued' AND available_at='infinity' AND test_to IS NOT NULL`, [event.payload.id]);
    }
  }

  private async enqueueProjections(sourceId:string,projected:Projection[],signal?:AbortSignal) {
    for (const delivery of projected) {
      await this.enqueueNotifications([{...delivery,sourceId}],signal,sourceId);
    }
    signal?.throwIfAborted();
    if (await releaseSummary(this.db.pool,sourceId)) this.worker.wake();
  }

  private async enqueueNotifications(notifications: Notification[], signal?: AbortSignal, summary?: string) {
    if (!notifications.length) return;
    signal?.throwIfAborted();
    const wake = await this.db.transaction(async ({client}) => {
      signal?.throwIfAborted();
      const sources = await claimSources(client, notifications);
      const routed = await this.route(client,notifications,sources,signal);
      const digest: DigestAppend[] = [];
      let wake = false;
      for (const [id,{items,daily,instant}] of routed) {
        signal?.throwIfAborted();
        if (daily.length) digest.push({eventId:id,recipients:daily,items});
        if (!instant.length) continue;
        const {projectId,issueId,actorId,at} = items[0]!;
        if (summary) {
          await this.batch(client,summary,projectId,instant,items,issueId,actorId,at);
        } else {
          await this.notifications(client,instant,items,issueId,actorId,at);
          wake ||= instant.some(entry => entry.timing === 'immediate' || !issueId || entry.kinds.includes('deleted'));
        }
      }
      await appendDigestItems(client, digest);
      signal?.throwIfAborted();
      return wake;
    });
    if (wake) this.worker.wake();
  }

  private async route(client: PoolClient, projections: Projection[], sources: Map<string,Source>, signal?: AbortSignal) {
    const mail = new Map<string,RoutedMail>();
    if (!sources.size) return mail;
    const claimed = new Map(projections.filter(({event}) => sources.has(event.id)).map(({event}) => [event.id,event]));
    await this.access.lockPermissionChanges(client, 'shared');
    const routed = await notificationTargetsBatch(client,this.access,[...claimed.values()]);
    const audience = new Set([...routed.values()].flatMap(({visible}) => visible));
    if (!audience.size) return mail;
    const preferences = await mailPreferences(client,[...audience]);
    for (const id of claimed.keys()) {
      signal?.throwIfAborted();
      const targets = routed.get(id);
      if (!targets) continue;
      const {projectId,issueId,sprintId,versionId,actorId,changes,recipients,visible} = targets;
      const {at,writerXid} = sources.get(id)!;
      const daily: RoutedRecipient[] = [];
      const instant: RoutedRecipient[] = [];
      for (const userId of visible) {
        const preference = preferences.get(userId);
        if (!preference || (preference.muteOwnActions && userId === actorId)) continue;
        const kinds = changes.filter(change => (preference.events[change.kind] ?? defaultNotificationPreferences.events[change.kind])
          && recipients.get(userId)?.has(change.kind)).map(change => change.kind);
        if (kinds.length) {
          const target = preference.digest === 'daily' ? daily : instant;
          target.push({id:userId,zone:preference.zone,timing:preference.timing,kinds});
        }
      }
      if (!daily.length && !instant.length) continue;
      const items = changes.map(change => ({...change,projectId,issueId,sprintId,versionId,actorId,at,writerXid}));
      mail.set(id,{items,daily,instant});
    }
    return mail;
  }

  private async batch(client: PoolClient,batchId: string,projectId: string,recipients: RoutedRecipient[],items: MailItem[],
    issueId: string | undefined,actorId: string | undefined,at: string,
  ) {
    const proposed = JSON.stringify(recipients.map(({id,kinds}) => ({
      id,items:items.filter(item => kinds.includes(item.kind)),
    })));
    await client.query(`
      INSERT INTO mail_delivery(user_id,group_key,notification_batch_id,items,issue_id,actor_id,first_event_at,last_event_at,available_at)
      SELECT r.id,concat_ws(':','batch',$2::uuid,$3::uuid,r.id),$2,r.items,$4,$5,$6,$6,'infinity'
      FROM jsonb_to_recordset($1::jsonb) r(id uuid,items jsonb)
      WHERE EXISTS (SELECT 1 FROM mail_smtp) ORDER BY r.id
      ON CONFLICT(group_key) WHERE state='queued' DO UPDATE
      SET items=mail_delivery.items||excluded.items,issue_id=CASE WHEN mail_delivery.issue_id=excluded.issue_id THEN excluded.issue_id END,
        first_event_at=least(mail_delivery.first_event_at,excluded.first_event_at),
        last_event_at=greatest(mail_delivery.last_event_at,excluded.last_event_at)`,
    [proposed,batchId,projectId,issueId,actorId,at]);
  }

  private async notifications(
    client: PoolClient, recipients: RoutedRecipient[], items: MailItem[], issueId: string | undefined,
    actorId: string | undefined, at: string,
  ) {
    const input = JSON.stringify(recipients.map(({id,timing,kinds}) => ({
      id, grouped: timing === 'grouped' && !!issueId && !kinds.includes('deleted'), items: items.filter(item => kinds.includes(item.kind)),
    })));
    // Live and replay lanes serialize only the recipient/issue pairs they share.
    if (issueId && recipients.some(recipient => recipient.timing === 'grouped')) {
      await client.query(`
        SELECT pg_advisory_xact_lock(hashtextextended('mail.issue:'||$2::uuid::text||':'||r.id::text,0))
        FROM (SELECT id FROM jsonb_to_recordset($1::jsonb) q(id uuid,grouped boolean) WHERE grouped ORDER BY id) r`,
      [input,issueId]);
    }
    await client.query(`
      INSERT INTO mail_delivery(user_id,group_key,items,issue_id,actor_id,first_event_at,last_event_at,available_at)
      SELECT r.id,CASE WHEN r.grouped THEN coalesce(existing.group_key,
          concat_ws(':',r.id,$2::uuid,$4::timestamptz::text)) END,
        r.items,$2,$3,$4,$4,
        CASE WHEN r.grouped THEN greatest($4::timestamptz+$5::int*interval '1 millisecond',
          statement_timestamp()+interval '1 second') ELSE statement_timestamp() END
      FROM jsonb_to_recordset($1::jsonb) r(id uuid,grouped boolean,items jsonb)
      LEFT JOIN LATERAL (
        SELECT d.group_key FROM mail_delivery d
        WHERE r.grouped AND d.user_id=r.id AND d.issue_id=$2 AND d.state='queued' AND NOT d.digest AND d.group_key IS NOT NULL
          AND d.bulk_project_id IS NULL
          AND $4::timestamptz<d.first_event_at+$5::int*interval '1 millisecond'
          AND d.last_event_at<$4::timestamptz+$5::int*interval '1 millisecond'
        ORDER BY d.first_event_at DESC LIMIT 1 FOR UPDATE
      ) existing ON true
      WHERE EXISTS (SELECT 1 FROM mail_smtp) ORDER BY r.id
      ON CONFLICT(group_key) WHERE state='queued' DO UPDATE SET items=mail_delivery.items||excluded.items,
        first_event_at=least(mail_delivery.first_event_at,excluded.first_event_at),
        last_event_at=greatest(mail_delivery.last_event_at,excluded.last_event_at),
        available_at=least(mail_delivery.available_at,excluded.available_at)`,
    [input,issueId,actorId,at,notificationGroupMs]);
  }
}

async function releaseSummary(client: Pick<PoolClient,'query'>, sourceId: string) {
  const released = await client.query(`UPDATE mail_delivery SET available_at=statement_timestamp()
    WHERE notification_batch_id=$1 AND state='queued' AND available_at='infinity'`,[sourceId]);
  return !!released.rowCount;
}

async function claimSources(client: PoolClient, notifications: Notification[]) {
  const {rows} = await client.query<Source>(`
    WITH input AS MATERIALIZED (
      SELECT DISTINCT ON (id) id,source,writer FROM unnest($1::uuid[],$2::uuid[],$3::text[]) inputs(id,source,writer) ORDER BY id
    ), claimed AS (
      INSERT INTO mail_source_events(event_id)
      SELECT id FROM input ORDER BY id ON CONFLICT DO NOTHING RETURNING event_id
    ), sources AS MATERIALIZED (
      SELECT e.id,e.created_at::text AS at,e.writer_xid::text AS "writerXid"
      FROM (SELECT DISTINCT source FROM input) sources
      CROSS JOIN LATERAL (
        SELECT id,created_at,writer_xid FROM outbox_events
        WHERE id=sources.source AND created_at > statement_timestamp()-interval '7 days' LIMIT 1
      ) e
    )
    SELECT i.id,s.at,coalesce(i.writer,s."writerXid") AS "writerXid"
    FROM claimed c JOIN input i ON i.id=c.event_id JOIN sources s ON s.id=i.source`,
  [notifications.map(({event}) => event.id), notifications.map(({sourceId}) => sourceId),
    notifications.map(({writerXid}) => writerXid ?? null)]);
  return new Map(rows.map(row => [row.id,row]));
}

async function mailPreferences(client: PoolClient, ids: string[]) {
  const {rows} = await client.query<Preference>(`
    SELECT m.user_id AS id,m.events,m.digest,m.timing,
      coalesce(u.time_zone,(SELECT admin_site_setting_text('timeZone'))) AS zone,
      coalesce((n.preferences->>'muteOwnActions')::boolean,
        (SELECT NOT (admin_site_setting('defaults')->>'notifyOwnChanges')::boolean),true) AS "muteOwnActions"
    FROM mail_preferences m JOIN users u ON u.id=m.user_id LEFT JOIN notification_state n ON n.user_id=m.user_id
    WHERE m.enabled AND NOT u.service_account AND u.active AND m.user_id=ANY($1::uuid[])`, [ids]);
  return new Map(rows.map(row => [row.id,row]));
}
