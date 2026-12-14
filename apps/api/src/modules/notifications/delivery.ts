import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import {
  defaultNotificationPreferences,
  type DeliveredEvent, type NotificationDisplayChange, type NotificationPreferences,
} from '@taskcup/shared';
import { AccessService, Database, EventBus, type Transaction } from '../../core';
import {commentAudienceSql,commentEventSnapshotSql,commentSubjectKeys} from '../../core/comment-audience';
import {acknowledgeApprovalRequest, deferApprovalRequest, resumeApprovalRequest} from '../../core/deferred-approval-request';
import {guardPermissions, withScopedPermissionSnapshot} from '../../core/permission-snapshot';
import type {notificationRecipients} from './recipients';
import {bulkNotificationDeliveries, notificationDeliveries, notificationGroupMs, notificationTargets, type NotificationDeliveryChange} from './targets';

import {readSiteSetting} from '../../core/site-settings';
import {backfillReady} from '../../core/backfill-readiness';
import {notificationGroupsBackfill} from './comment-backfills';

type ReactionEvent = Extract<DeliveredEvent,{type:'comment.reaction.changed'}>;
type NoticeUpdate = {
  id:string;
  changes:(NotificationDisplayChange & Pick<NotificationDeliveryChange,'commentAccess'|'commentNextAccess'>)[];
};
type SourceEvent = {at:string; position:string; writerXid:string; expired:boolean};
const groupWindow = "(interval '1 millisecond' * " + notificationGroupMs + ')';
// Recipients per transaction. A portion reads permissions without the shared lock and takes it only to commit.
export const notificationPortion = 500;
const optimisticAttempts = 3;

export function publishNotificationChange(tx: Transaction, userIds: string[], issueId?:string) {
  if (userIds.length) tx.publish({type: 'notification.changed', payload: {userIds,...(issueId && {issueId})}});
}

export async function lockNotificationState(tx: Transaction, userIds: readonly string[]) {
  await tx.client.query(
    `INSERT INTO notification_state(user_id) SELECT id FROM users WHERE id=ANY($1::uuid[]) ORDER BY id
     ON CONFLICT DO NOTHING`, [userIds],
  );
  const {rows} = await tx.client.query<{id: string; preferences: Partial<NotificationPreferences>}>(
    `SELECT user_id AS id,preferences FROM notification_state
     WHERE user_id=ANY($1::uuid[]) ORDER BY user_id FOR UPDATE`, [userIds],
  );
  return rows;
}

async function enabledChanges(
  tx: Transaction, ids: string[], recipients: Awaited<ReturnType<typeof notificationRecipients>>,
  actorId: string, changes: NotificationDeliveryChange[], eventId?: string,
) {
  const locked = await lockNotificationState(tx, ids);
  // A retried portion skips people who already have this event; the state rows serialize the check.
  const delivered = eventId ? (await tx.client.query<{user_id: string}>(`SELECT c.user_id FROM unnest($2::uuid[]) person(id)
    CROSS JOIN LATERAL (SELECT user_id FROM notification_changes WHERE event_id=$1 AND user_id=person.id) c`, [eventId, ids])).rows : [];
  const done = new Set(delivered.map(row => row.user_id));
  const states = locked.filter(state => !done.has(state.id));
  const notifyOwnChanges = states.some(state => state.id === actorId && state.preferences.muteOwnActions === undefined)
    && (await readSiteSetting(tx.client, 'defaults')).notifyOwnChanges;
  return states.flatMap(({id, preferences}) => {
    if (id === actorId && (preferences.muteOwnActions ?? !notifyOwnChanges)) return [];
    const enabled = changes.filter(({kind}) => recipients.get(id)?.has(kind) &&
      (preferences.events?.[kind] ?? defaultNotificationPreferences.events[kind]));
    return enabled.length ? [{id, changes: enabled}] : [];
  });
}

@Injectable()
export class NotificationDelivery implements OnModuleInit, OnModuleDestroy {
  private unsubscribe?: () => void;
  private readonly logger = new Logger(NotificationDelivery.name);

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  onModuleInit() {
    this.unsubscribe = this.bus.subscribe(
      (event, signal) => this.deliver(event, signal),
      {mode: 'durable', name: 'notifications.deliver'},
    );
  }

  onModuleDestroy() {
    this.unsubscribe?.();
  }

  async deliver(event: DeliveredEvent, signal?: Pick<AbortSignal, 'throwIfAborted'>) {
    if (event.type === 'workflow.approval.reconciled' && event.payload.readyRoundId) {
      const {readyRoundId:approvalId} = event.payload;
      const anchor = await resumeApprovalRequest(this.db.pool, 'notification', approvalId);
      if (!anchor) return;
      await this.deliverOne(anchor.event, anchor.sourceId, signal, anchor.writerXid);
      await acknowledgeApprovalRequest(this.db.pool, 'notification', approvalId);
      return;
    }
    if (event.type === 'bulk.completed') {
      for (const delivery of await bulkNotificationDeliveries(this.db.pool,event))
        await this.deliverOne(delivery.event,event.id,signal,delivery.writerXid);
      return;
    }
    if (event.type === 'comment.reaction.changed' && event.payload.reacted)
      return this.deliverReaction(event,signal);
    for (const delivery of notificationDeliveries(event))
      await this.deliverOne(delivery,event.id,signal);
  }

  private async deliverOne(event:ReturnType<typeof notificationDeliveries>[number], sourceId:string,
    signal?:Pick<AbortSignal,'throwIfAborted'>, writerXid?: string | null) {
    let after: string | undefined;
    do after = await this.deliverPortion(event, sourceId, signal, writerXid, after);
    while (after);
  }

  // Approval fanout retries with a fresh snapshot after a permission change.
  // The durable handler can resume from the last committed portion.
  private deliverPortion(event:ReturnType<typeof notificationDeliveries>[number], sourceId:string,
    signal?:Pick<AbortSignal,'throwIfAborted'>, writerXid?: string | null, after?: string) {
    let attempt = 0;
    return this.db.transaction(async (tx) => {
      const {client} = tx;
      signal?.throwIfAborted();
      const approval = event.type === 'workflow.approval.required';
      if (approval && after === undefined && await deferApprovalRequest(client,'notification',{event,sourceId,writerXid}))
        return;
      const work = () => this.storePortion(tx, event, sourceId, signal, writerXid, after);
      if (approval) return withScopedPermissionSnapshot(client, work);
      const guard = await guardPermissions(client, attempt++ < optimisticAttempts ? 'snapshot' : 'locked');
      const next = await work();
      await guard.confirm();
      return next;
    });
  }

  private async storePortion(tx: Transaction, event: ReturnType<typeof notificationDeliveries>[number], sourceId: string,
    signal?: Pick<AbortSignal,'throwIfAborted'>, writerXid?: string | null, after?: string) {
    const claimed = await this.claim(tx, event.id, sourceId, after);
    if (!claimed) return;
    const {client} = tx;
    const targets = await notificationTargets(client, this.access, event, sourceId, writerXid ?? claimed.source.writerXid,
      {after: claimed.after, limit: notificationPortion});
    if (!targets) return;
    const {issueId, sprintId, versionId, actorId, changes, recipients, visible, next} = targets;
    const updates = await enabledChanges(tx, visible, recipients, actorId, changes, event.type === 'workflow.approval.required' ? event.id : undefined);
    await this.write(tx, updates, {issueId, sprintId, versionId, actorId}, event.id, claimed.source, signal,
      'commentId' in event.payload, event.type === 'issue.deleted');
    await (next ? client.query(`INSERT INTO notification_fanouts(event_id,after_user) VALUES($1,$2)
      ON CONFLICT (event_id) DO UPDATE SET after_user=excluded.after_user`, [event.id, next])
      : client.query('DELETE FROM notification_fanouts WHERE event_id=$1', [event.id]));
    return next;
  }

  private async write(tx: Transaction, updates: Awaited<ReturnType<typeof enabledChanges>>,
    {issueId, sprintId, versionId, actorId}: {issueId?: string; sprintId?: string; versionId?: string; actorId: string},
    eventId: string, sourceEvent: SourceEvent, signal?: Pick<AbortSignal,'throwIfAborted'>, hasCommentChanges = false, standalone = false) {
    const {client} = tx;
    if (!updates.length) return;

    if (sprintId || versionId) {
      await client.query(
        `WITH recipients AS (
           SELECT id,changes,gen_random_uuid() AS notification_id
           FROM jsonb_to_recordset($1::jsonb) AS r(id uuid,changes jsonb)
         ), groups AS (
           INSERT INTO notifications(id,user_id,sprint_id,actor_id,first_event_at,last_event_at,release_version_id)
           SELECT notification_id,id,$2,$3,$4,$4,$7 FROM recipients
         ), recorded AS (
           INSERT INTO notification_changes(event_id,user_id,notification_id,event_at,event_position,changes)
           SELECT $5,id,notification_id,$4,$6,changes FROM recipients
         )
         UPDATE notification_state s SET unread_count=s.unread_count+1 FROM recipients r WHERE s.user_id=r.id`,
        [JSON.stringify(updates), sprintId ?? null, actorId, sourceEvent.at, eventId, sourceEvent.position, versionId ?? null],
      );
      signal?.throwIfAborted();
      publishNotificationChange(tx, updates.map(({id}) => id));
      return;
    }

    if (!issueId) return;
    await this.recordIssueGroup(tx,issueId,actorId,eventId,sourceEvent,updates,hasCommentChanges,standalone);
    signal?.throwIfAborted();
    publishNotificationChange(tx, updates.map(({id}) => id),issueId);
  }

  private async deliverReaction(event:ReactionEvent, signal?:Pick<AbortSignal,'throwIfAborted'>) {
    const {issueId,projectId,commentId,actorId,reaction,commentAccess} = event.payload;
    await this.db.transaction(async tx => {
      const {client} = tx;
      signal?.throwIfAborted();
      const claim = await this.claim(tx,event.id,event.id);
      if (!claim) return;
      const {source} = claim;
      await this.access.lockPermissionChanges(client,'shared');
      const issue = await client.query(`SELECT FROM issues WHERE id=$1 AND project_id=$2
        AND deleted_at IS NULL AND archived_at IS NULL FOR SHARE`,[issueId,projectId]);
      if (!issue.rowCount) return;
      const {rows:[recipient]} = await client.query<{id:string}>(`
        WITH source AS MATERIALIZED (
          SELECT c.*,${commentSubjectKeys('c.author_id','$7')} AS author_keys,${commentSubjectKeys('$3','$7')} AS actor_keys
          FROM issue_comments c JOIN issue_comment_reactions r ON r.comment_id=c.id
          WHERE c.id=$1 AND c.issue_id=$2 AND r.user_id=$3 AND r.reaction=$4 AND r.writer_xid=$5 AND c.author_id<>r.user_id
        )
        SELECT c.author_id AS id FROM source c
        WHERE ${commentAudienceSql('c','author_keys')} AND ${commentAudienceSql('c','actor_keys')}
          AND ${commentEventSnapshotSql('$6::jsonb','author_keys')} AND ${commentEventSnapshotSql('$6::jsonb','actor_keys')}`,
      [commentId,issueId,actorId,reaction,source.writerXid,commentAccess ?? null,projectId]);
      if (!recipient || (await this.access.readersOfIssue({issueId,projectId},[recipient.id,actorId],client)).length!==2) return;
      const [state] = await lockNotificationState(tx,[recipient.id]);
      if (!(state?.preferences.events?.commented ?? defaultNotificationPreferences.events.commented)) return;
      await this.recordIssueGroup(tx,issueId,actorId,event.id,source,[{
        id:recipient.id, changes:[{kind:'commentReacted',commentId,...(commentAccess && {commentAccess})}],
      }],true);
      signal?.throwIfAborted();
      publishNotificationChange(tx,[recipient.id],issueId);
    });
  }

  private async recordIssueGroup(
    {client}:Transaction,issueId:string,actorId:string,eventId:string,sourceEvent:SourceEvent,updates:NoticeUpdate[],hasCommentChanges:boolean,standalone = false,
  ) {
    // The state rows serialize deliveries, reads and retention for the same recipient.
    // Only an open group can move its start backward when an earlier event arrives.
    await client.query(
      `WITH recipients AS (
         SELECT * FROM jsonb_to_recordset($1::jsonb) AS r(id uuid,changes jsonb)
       ), targets AS MATERIALIZED (
         SELECT r.*,g.id AS existing_id,g.read_at IS NOT NULL AS was_read,
           coalesce(g.id,gen_random_uuid()) AS group_id
         FROM recipients r LEFT JOIN LATERAL (
           SELECT n.id,n.read_at FROM notifications n
           WHERE NOT $8 AND n.user_id=r.id AND n.issue_id=$2 AND n.actor_id=$3
             AND n.first_event_at <= $4::timestamptz+${groupWindow}
             AND n.last_event_at BETWEEN $4::timestamptz-${groupWindow} AND $4::timestamptz+${groupWindow}
             AND ($4::timestamptz >= n.first_event_at OR n.last_event_at >= statement_timestamp()-${groupWindow})
           ORDER BY n.first_event_at DESC LIMIT 1
         ) g ON true
       ), new_groups AS (
         INSERT INTO notifications(id,user_id,issue_id,actor_id,first_event_at,last_event_at,has_comment_changes)
         SELECT group_id,id,$2,$3,$4,$4,$7 FROM targets WHERE existing_id IS NULL
       ), updated_groups AS (
         UPDATE notifications n SET first_event_at=least(n.first_event_at,$4),
           last_event_at=greatest(n.last_event_at,$4),read_at=NULL,has_comment_changes=n.has_comment_changes OR $7
           ${backfillReady(notificationGroupsBackfill) ? '' : ',last_read_at=coalesce(n.last_read_at,n.read_at)'}
         FROM targets t WHERE n.id=t.existing_id
       ), recorded AS (
         INSERT INTO notification_changes(event_id,user_id,notification_id,event_at,event_position,changes)
         SELECT $5,id,group_id,$4,$6,changes FROM targets
       )
       UPDATE notification_state s SET unread_count=s.unread_count+1 FROM targets t
       WHERE t.id=s.user_id AND (t.existing_id IS NULL OR t.was_read)`,
      [JSON.stringify(updates), issueId, actorId, sourceEvent.at,eventId,sourceEvent.position,hasCommentChanges,standalone],
    );
  }

  // The receipt marks a delivered event. While a fanout is in portions its progress row is kept
  // beside the receipt, so a redelivery resumes there instead of skipping the remaining recipients.
  private async claim({client}: Transaction, eventId: string, sourceId: string, after?: string) {
    let resume = after;
    if (after === undefined) {
      const receipt = await client.query('INSERT INTO notification_events(id) VALUES($1) ON CONFLICT DO NOTHING', [eventId]);
      if (!receipt.rowCount) {
        const {rows: [progress]} = await client.query<{after: string}>(
          'SELECT after_user AS after FROM notification_fanouts WHERE event_id=$1', [eventId]);
        if (!progress) return undefined;
        resume = progress.after;
      }
    }
    const {rows: [source]} = await client.query<SourceEvent>(
      `SELECT created_at::text AS at,position,writer_xid::text AS "writerXid",
        created_at < statement_timestamp()-interval '90 days' AS expired
        FROM outbox_events WHERE id=$1`, [sourceId],
    );
    if (!source) this.logger.warn('Skipping notification for outbox event ' + eventId + ' without created_at');
    return source && !source.expired ? {source, after: resume} : undefined;
  }
}
