import type { NotificationKind } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import type { MailItem } from './enqueue';

type DigestRecipient = {id: string; kinds: NotificationKind[]; zone: string};
export type DigestAppend = {eventId: string; recipients: DigestRecipient[]; items: MailItem[]};

export async function appendDigestItems(client: PoolClient, appends: DigestAppend[]) {
  if (!appends.length) return;
  const {rows} = await client.query<{event_id: string; digest_id: string}>(`
    WITH sources AS MATERIALIZED (
      SELECT (entry->>'id')::uuid AS id,entry->'items' AS items,nextval('mail_digest_source_id') AS digest_id
      FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY s(entry,position) ORDER BY position
    )
    UPDATE mail_source_events m SET digest_id=s.digest_id,digest_items=s.items FROM sources s
    WHERE m.event_id=s.id RETURNING m.event_id,m.digest_id`,
  [JSON.stringify(appends.map(({eventId, items}) => ({id: eventId, items})))]);
  const sources = new Map(rows.map(row => [row.event_id, row.digest_id]));
  const recipients = new Map<string, {
    id: string; zone: string; entries: {source: string; kinds: NotificationKind[]}[];
  }>();
  for (const append of appends) {
    const source = sources.get(append.eventId)!;
    for (const {id, zone, kinds} of append.recipients) {
      const recipient = recipients.get(id) ?? {id, zone, entries: []};
      recipient.entries.push({source, kinds});
      recipients.set(id, recipient);
    }
  }

  let pending = [...recipients.values()];
  while (pending.length) {
    const {rows} = await client.query<{id: string}>(`
      WITH targets AS MATERIALIZED (
        SELECT r.id,r.entries,r.id::text||':daily:'||day.date::text AS key,
          (day.date+time '08:00') AT TIME ZONE r.zone AS ready
        FROM jsonb_to_recordset($1::jsonb) r(id uuid,zone text,entries jsonb)
        CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE r.zone - interval '8 hours')::date+1 AS date) day
      ), existing AS MATERIALIZED (
        SELECT d.id,d.user_id FROM targets t JOIN mail_delivery d ON d.group_key=t.key
        WHERE d.state='queued' ORDER BY t.id FOR SHARE OF d
      ), created AS (
        INSERT INTO mail_delivery(user_id,group_key,digest,available_at)
        SELECT t.id,t.key,true,t.ready FROM targets t
        WHERE NOT EXISTS (SELECT 1 FROM existing e WHERE e.user_id=t.id)
          AND EXISTS (SELECT 1 FROM mail_smtp)
        ORDER BY t.id ON CONFLICT(group_key) WHERE state='queued' DO NOTHING
        RETURNING id,user_id
      ), members AS MATERIALIZED (
        SELECT * FROM existing UNION ALL SELECT * FROM created
      ), recorded AS (
        INSERT INTO mail_digest_items(delivery_id,source_id,kinds)
        SELECT m.id,e.source,e.kinds FROM members m JOIN targets t ON t.id=m.user_id
        CROSS JOIN LATERAL jsonb_to_recordset(t.entries) e(source bigint,kinds text[])
      )
      SELECT user_id AS id FROM members`, [JSON.stringify(pending)]);
    if (rows.length === pending.length) return;
    if (!(await client.query('SELECT 1 FROM mail_smtp')).rowCount) return;
    // A concurrent insert can win after the statement takes its snapshot.
    const added = new Set(rows.map(row => row.id));
    pending = pending.filter(row => !added.has(row.id));
  }
}
