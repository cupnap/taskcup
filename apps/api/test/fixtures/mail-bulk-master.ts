// Bulk enqueue path retained from the previous release (mail/enqueue.ts) for mixed-version recovery tests.
import {defaultNotificationPreferences,type DeliveredEvent,type MailPreferences,type NotificationKind} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {AccessService,Database} from '../../src/core';
import {bulkNotificationDeliveries,notificationGroupMs,notificationTargetsBatch,type NotificationDeliveryChange} from '../../src/modules/notifications';
import {appendDigestItems,type DigestAppend} from '../../src/modules/mail/digest';
import {readableWorklog,worklogEntryProject,worklogEntryProjectJoin} from '../../src/modules/worklog';

interface MailItem extends NotificationDeliveryChange {
  projectId: string;
  issueId?: string;
  sprintId?: string;
  versionId?: string;
  at: string;
  actorId?: string;
  writerXid?: string;
  worklogId?: string;
}

type Preference = Pick<MailPreferences, 'digest' | 'timing'> & {
  id: string; zone: string; events: Record<NotificationKind, boolean>; muteOwnActions: boolean;
};
type Entry = Omit<Preference, 'events' | 'muteOwnActions'> & {kinds: NotificationKind[]};
type Notification = {
  event: Awaited<ReturnType<typeof bulkNotificationDeliveries>>[number]['event']; sourceId: string; worklogId?: string; writerXid?: string | null; bulk?: boolean;
};
type Source = {id: string; at: string; writerXid: string};
const bulkEnqueueBatchSize = 50;

export class MasterBulkMailEnqueue {
  constructor(private readonly db:Database,private readonly access:AccessService) {}

  async enqueueBulk(event:DeliveredEvent,signal:AbortSignal) {
    if (event.type!=='bulk.completed' || !event.payload.notify) return;
    const pending: Notification[] = [];
    for (const {event: delivery, writerXid} of await bulkNotificationDeliveries(this.db.pool,event)) {
      pending.push({event:delivery,sourceId:event.id,writerXid,bulk:true});
      if (pending.length===bulkEnqueueBatchSize) await this.enqueueNotifications(pending.splice(0),signal);
    }
    await this.enqueueNotifications(pending,signal);
  }

  private async enqueueNotifications(notifications: Notification[], signal?: AbortSignal) {
    if (!notifications.length) return;
    signal?.throwIfAborted();
    const enabled = await this.db.pool.query(
      'SELECT 1 FROM mail_smtp WHERE EXISTS (SELECT 1 FROM mail_preferences WHERE enabled)',
    );
    if (!enabled.rowCount) return;
    await this.db.transaction(async ({client}) => {
      signal?.throwIfAborted();
      const sources = await claimSources(client, notifications);
      if (!sources.size) return;
      const claimed = new Map(notifications.filter(({event}) => sources.has(event.id)).map(n => [n.event.id, n]));
      await this.access.lockPermissionChanges(client, 'shared');
      const routed = await notificationTargetsBatch(client, this.access, [...claimed.values()].map(({event}) => event));
      const audience = new Set<string>();
      const worklogs = [];
      for (const [id, targets] of routed) {
        const worklogId = claimed.get(id)!.worklogId;
        if (worklogId) worklogs.push({id, worklogId, issueId: targets.issueId, projectId: targets.projectId, people: targets.visible});
        else for (const userId of targets.visible) audience.add(userId);
      }
      const worklogReaders = new Map<string, string[]>();
      if (worklogs.length) {
        const entryProject = worklogEntryProject('w');
        const {rows} = await client.query<{id: string; people: string[]}>(`
          SELECT e.id,array_agg(recipient.id) AS people
          FROM jsonb_to_recordset($1::jsonb) e(id uuid,"worklogId" uuid,"issueId" uuid,"projectId" uuid,people uuid[])
          JOIN worklog_entries w ON w.id=e."worklogId" AND w.issue_id=e."issueId" ${worklogEntryProjectJoin('w')}
          CROSS JOIN unnest(e.people) recipient(id)
          WHERE ${entryProject}=e."projectId" AND ${readableWorklog('w.restriction', 'recipient.id', entryProject)}
          GROUP BY e.id`, [JSON.stringify(worklogs)]);
        for (const {id, people} of rows) {
          worklogReaders.set(id,people);
          for (const userId of people) audience.add(userId);
        }
      }
      if (!audience.size) return;
      const preferences = await mailPreferences(client, [...audience]);
      const digest: DigestAppend[] = [];
      for (const [id, {worklogId, bulk}] of claimed) {
        const targets = routed.get(id);
        if (!targets) continue;
        const {projectId, issueId, sprintId, versionId, actorId, changes, recipients} = targets;
        const {at, writerXid} = sources.get(id)!;
        const visible = worklogId ? worklogReaders.get(id) ?? [] : targets.visible;
        const entries = visible.flatMap(userId => {
          const preference = preferences.get(userId);
          if (!preference || (preference.muteOwnActions && userId === actorId)) return [];
          const {events, muteOwnActions: _mute, ...row} = preference;
          const kinds = changes.filter(change => (events[change.kind] ?? defaultNotificationPreferences.events[change.kind])
            && recipients.get(userId)?.has(change.kind)).map(change => change.kind);
          return kinds.length ? [{...row, kinds}] : [];
        });
        if (!entries.length) continue;
        const items: MailItem[] = changes.map(change => ({
          ...change, projectId, issueId, sprintId, versionId, actorId, at, writerXid, worklogId,
        }));
        const daily = entries.filter(entry => entry.digest === 'daily');
        const instant = entries.filter(entry => entry.digest !== 'daily');
        if (daily.length) digest.push({eventId: id, recipients: daily, items});
        if (instant.length) await this.notifications(client, instant, items, issueId, actorId, at, bulk ? projectId : null);
      }
      await appendDigestItems(client, digest);
      signal?.throwIfAborted();
    });
  }

  private async notifications(
    client: PoolClient, recipients: Entry[], items: MailItem[], issueId: string | undefined, actorId: string, at: string,
    bulkProjectId:string|null,
  ) {
    const input = JSON.stringify(recipients.map(({id,timing,kinds}) => ({
      id, grouped: timing === 'grouped' && !!issueId, items: items.filter(item => kinds.includes(item.kind)),
    })));
    // Live and replay lanes serialize only the recipient/issue pairs they share.
    if (issueId && recipients.some(recipient => recipient.timing === 'grouped')) {
      await client.query(`
        SELECT pg_advisory_xact_lock(hashtextextended('mail.issue:'||$2::uuid::text||':'||r.id::text,0))
        FROM (SELECT id FROM jsonb_to_recordset($1::jsonb) q(id uuid,grouped boolean) WHERE grouped ORDER BY id) r`,
      [input,issueId]);
    }
    await client.query(`
      INSERT INTO mail_delivery(user_id,group_key,items,issue_id,actor_id,first_event_at,last_event_at,available_at,bulk_project_id)
      SELECT r.id,CASE WHEN r.grouped THEN coalesce(existing.group_key,
          concat_ws(':',r.id,$2::uuid,$4::timestamptz::text,$6::uuid)) END,
        r.items,$2,$3,$4,$4,
        CASE WHEN r.grouped THEN greatest($4::timestamptz+$5::int*interval '1 millisecond',
          statement_timestamp()+interval '1 second') ELSE statement_timestamp() END,$6
      FROM jsonb_to_recordset($1::jsonb) r(id uuid,grouped boolean,items jsonb)
      LEFT JOIN LATERAL (
        SELECT d.group_key FROM mail_delivery d
        WHERE r.grouped AND d.user_id=r.id AND d.issue_id=$2 AND d.state='queued' AND NOT d.digest AND d.group_key IS NOT NULL
          AND d.bulk_project_id IS NOT DISTINCT FROM $6
          AND $4::timestamptz<d.first_event_at+$5::int*interval '1 millisecond'
          AND d.last_event_at<$4::timestamptz+$5::int*interval '1 millisecond'
        ORDER BY d.first_event_at DESC LIMIT 1 FOR UPDATE
      ) existing ON true
      WHERE EXISTS (SELECT 1 FROM mail_smtp) ORDER BY r.id
      ON CONFLICT(group_key) WHERE state='queued' DO UPDATE SET items=mail_delivery.items||excluded.items,
        first_event_at=least(mail_delivery.first_event_at,excluded.first_event_at),
        last_event_at=greatest(mail_delivery.last_event_at,excluded.last_event_at),
        available_at=least(mail_delivery.available_at,excluded.available_at)`,
    [input,issueId,actorId,at,notificationGroupMs,bulkProjectId]);
  }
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
