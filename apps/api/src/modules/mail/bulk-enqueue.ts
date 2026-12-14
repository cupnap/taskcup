import type {PoolClient} from 'pg';
import {notificationGroupMs} from '../notifications';
import {appendDigestItems, type DigestAppend} from './digest';
import type {MailItem} from './enqueue';

export type RoutedRecipient = DigestAppend['recipients'][number] & {timing: 'grouped' | 'immediate'};
export type RoutedMail = {items: MailItem[]; instant: RoutedRecipient[]; daily: RoutedRecipient[]};
type Projection = {id: string; writerXid: string | null};
export type Source = {id: string; at: string; writerXid: string};

const liveSource = "e.id=$1 AND e.created_at>statement_timestamp()-interval '7 days'";

export const pendingBulkSourcesSql = `
    SELECT p.id,e.created_at::text AS at,coalesce(p.writer,e.writer_xid::text) AS "writerXid"
    FROM outbox_events e CROSS JOIN unnest($2::uuid[],$3::text[]) p(id,writer)
    WHERE ${liveSource}
      AND NOT EXISTS (SELECT FROM mail_source_events r WHERE r.event_id=p.id)
      AND NOT EXISTS (SELECT FROM mail_bulk_projections s WHERE s.source_id=$1 AND s.event_id=p.id)`;

export async function pendingBulkSources(client: PoolClient, sourceId: string, projections: Projection[]) {
  const {rows} = await client.query<Source>(pendingBulkSourcesSql,
  [sourceId,projections.map(p => p.id),projections.map(p => p.writerXid)]);
  return new Map(rows.map(row => [row.id,row]));
}

export async function stageBulkMail(client: PoolClient, sourceId: string, pending: Map<string,Source>, routed: Map<string,RoutedMail>) {
  if (!pending.size) return;
  await client.query(`
    INSERT INTO mail_bulk_projections(source_id,event_id,mail)
    SELECT $1,p.id,p.mail FROM jsonb_to_recordset($2::jsonb) p(id uuid,mail jsonb)
    ORDER BY p.id ON CONFLICT DO NOTHING`,
  [sourceId,JSON.stringify([...pending.keys()].map(id => ({id,mail:routed.get(id) ?? null})))]);
}

// The receipt insert arbitrates with master even when it commits a portion while
// this statement is running. Count receipts for projections with no recipients, too.
export const publishBulkReceiptsSql = `
    WITH live AS (
      SELECT FROM outbox_events e WHERE ${liveSource}
    ), staged AS (
      DELETE FROM mail_bulk_projections
      WHERE source_id=$1 AND ($2::uuid[] IS NOT NULL OR NOT EXISTS (SELECT FROM live))
      RETURNING event_id,mail
    ), claimed AS (
      INSERT INTO mail_source_events(event_id)
      SELECT s.event_id FROM staged s CROSS JOIN live
      JOIN unnest($2::uuid[]) requested(id) ON requested.id=s.event_id
      ORDER BY event_id ON CONFLICT DO NOTHING RETURNING event_id
    )
    SELECT source.live,published."eventId",published.mail,
      CASE WHEN NOT source.live THEN (SELECT count(*)::int FROM staged) ELSE 0 END AS discarded
    FROM (SELECT EXISTS (SELECT FROM live) AS live) source
    LEFT JOIN (
      SELECT s.event_id AS "eventId",s.mail,p.position
      FROM staged s JOIN claimed c USING (event_id)
      JOIN unnest($2::uuid[]) WITH ORDINALITY p(id,position) ON p.id=s.event_id
    ) published ON true
    ORDER BY published.position`;

type Publication = {live: boolean; discarded: number; eventId: string | null; mail: RoutedMail | null};
type Delivery = {id: string; grouped: boolean; items: MailItem[]};

export async function publishBulkMail(client: PoolClient, sourceId: string, eventIds: string[] | null) {
  const {rows} = await client.query<Publication>(publishBulkReceiptsSql,[sourceId,eventIds]);
  const {live,discarded,eventId} = rows[0]!;
  if (!eventIds || !eventId) return {live,discarded,wake:false};
  // A partial receipt win means master has already handled the rest. Preserve
  // its per-issue format even if the earlier letters have already been sent.
  const summaryId = rows.length===eventIds.length ? sourceId : null;
  const recipients = [...new Set(rows.flatMap(({mail}) => mail ? [...mail.instant,...mail.daily].map(({id}) => id) : []))];
  const {rows: active} = await client.query<{id: string}>(`
    SELECT u.id FROM users u JOIN mail_preferences p ON p.user_id=u.id
    WHERE u.id=ANY($1::uuid[]) AND u.active AND NOT u.service_account AND p.enabled
    ORDER BY u.id FOR KEY SHARE OF u`,[recipients]);
  const enabled = new Set(active.map(row => row.id));
  const deliveries = new Map<string,Delivery>();
  const digest: DigestAppend[] = [];
  for (const {eventId,mail} of rows) {
    if (!eventId || !mail) continue;
    const {items,instant,daily} = mail;
    const readers = daily.filter(recipient => enabled.has(recipient.id));
    if (readers.length) digest.push({eventId,items,recipients:readers});
    const {issueId,projectId} = items[0]!;
    for (const {id,kinds,timing} of instant) {
      if (!enabled.has(id)) continue;
      const grouped = !summaryId && timing==='grouped' && !!issueId;
      const key = summaryId ? id : grouped ? `${id}:${projectId}:${issueId}` : `${id}:${eventId}`;
      const delivery = deliveries.get(key) ?? {id,grouped,items:[]};
      delivery.items.push(...items.filter(item => kinds.includes(item.kind)));
      deliveries.set(key,delivery);
    }
  }
  const wake = await insertDeliveries(client,summaryId,deliveries);
  await appendDigestItems(client,digest);
  return {live,discarded,wake};
}

async function insertDeliveries(client: PoolClient, summaryId: string | null, deliveries: Map<string,Delivery>) {
  if (!deliveries.size) return false;
  const input = [...deliveries.values()].map(({id,grouped,items}) => {
    const {issueId,projectId,actorId,at} = items[0]!;
    return {id,grouped,items,projectId,actorId,at,issueId:items.every(item => item.issueId === issueId) ? issueId : null};
  });
  const result = await client.query(`
    INSERT INTO mail_delivery(user_id,notification_batch_id,group_key,items,issue_id,
      actor_id,first_event_at,last_event_at,available_at,bulk_project_id)
    SELECT s.id,$1,CASE WHEN $1::uuid IS NOT NULL THEN concat_ws(':','batch',$1::uuid,s.id)
        WHEN s.grouped AND i.id IS NOT NULL THEN concat_ws(':',s.id,i.id,s.at::text,s."projectId") END,
      s.items,i.id,s."actorId",s.at,s.at,
      CASE WHEN s.grouped THEN greatest(s.at+$3::int*interval '1 millisecond',
        statement_timestamp()+interval '1 second') ELSE statement_timestamp() END,s."projectId"
    FROM jsonb_to_recordset($2::jsonb) s(id uuid,grouped boolean,items jsonb,"issueId" uuid,"actorId" uuid,at timestamptz,"projectId" uuid)
    LEFT JOIN issues i ON i.id=s."issueId"
    WHERE EXISTS (SELECT FROM mail_smtp) ORDER BY s.id,s."issueId"
    ON CONFLICT(group_key) WHERE state='queued' DO UPDATE
    SET items=mail_delivery.items||excluded.items`,[summaryId,JSON.stringify(input),notificationGroupMs]);
  return !!result.rowCount;
}
