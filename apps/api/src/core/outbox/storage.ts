import type { PoolClient } from 'pg';
import type { DeliveredEvent, DomainEvent } from '@taskcup/shared';
import { lockSeeds } from './claims';
import type { DurableSubscription } from './subscription';

export type Position = { writer_xid: string; position: string };
export type Row = DeliveredEvent & Position;
export type DeadLetter = DeliveredEvent & { letter_id: string; retry_attempts: number };
export type Connection = Pick<PoolClient, 'query'>;

export async function appendEvents(client: PoolClient, events: DomainEvent[]) {
  if (!events.length) return;
  await client.query(
    `INSERT INTO outbox_events(type,payload)
     SELECT event.type,event.payload FROM jsonb_to_recordset($1::jsonb) AS event(type text,payload jsonb)`,
    [JSON.stringify(events)],
  );
}

export async function markDeclared(
  db: Connection,
  subscriptions: DurableSubscription[],
) {
  if (!subscriptions.length) return;
  // Start below any open writer and skip events already visible at registration.
  await db.query(
    `INSERT INTO outbox_consumers(consumer,writer_xid,position,start_snapshot)
     SELECT name,CASE WHEN from_beginning THEN '0'::xid8 ELSE pg_snapshot_xmin(s) END,
            0,CASE WHEN NOT from_beginning AND pg_snapshot_xmin(s)<pg_snapshot_xmax(s) THEN s END
     FROM unnest($1::text[],$2::boolean[]) AS declarations(name,from_beginning)
     CROSS JOIN pg_current_snapshot() AS s ORDER BY name
     ON CONFLICT (consumer) DO UPDATE SET last_seen_at=clock_timestamp()`,
    [
      subscriptions.map(({ name }) => name),
      subscriptions.map(({ fromBeginning }) => fromBeginning ?? false),
    ],
  );
}

export async function readEvents(
  db: Connection,
  cursor: Position,
  limit: number,
  snapshot: string | null,
) {
  // XIDs order transactions, position orders events within one transaction.
  // No transaction below xmin can append more rows, even after a late commit.
  return (
    await db.query<Row>(
      `SELECT writer_xid,position,id,type,payload FROM outbox_events
     WHERE (writer_xid,position)>($1::xid8,$2::bigint)
       AND writer_xid < pg_snapshot_xmin(pg_current_snapshot())
       AND ($3::pg_snapshot IS NULL OR NOT pg_visible_in_snapshot(writer_xid,$3))
     ORDER BY writer_xid,position LIMIT $4`,
      [cursor.writer_xid, cursor.position, snapshot, limit],
    )
  ).rows;
}

export async function readVisiblePosition(db: Connection) {
  const { rows: [head] } = await db.query<{
    writer_xid: string | null; position: string | null; blocked: boolean;
  }>(
    `SELECT e.writer_xid,e.position, EXISTS (
       SELECT FROM outbox_events WHERE writer_xid >= pg_snapshot_xmin(s)
     ) AS blocked
     FROM pg_current_snapshot() s
     LEFT JOIN LATERAL (
       SELECT writer_xid,position FROM outbox_events WHERE writer_xid < pg_snapshot_xmin(s)
       ORDER BY writer_xid DESC,position DESC LIMIT 1
     ) e ON true`,
  );
  return {
    position: head?.writer_xid ? `${head.writer_xid}/${head.position}` : null,
    blocked: head?.blocked ?? false,
  };
}

export async function readReplayConsumers(db: Connection, names: string[]) {
  if (!names.length) return [];
  const { rows } = await db.query<{ name: string; wait_ms: number }>(
    `SELECT name,greatest(0,ceil((extract(epoch FROM next.retry_at)
       -extract(epoch FROM statement_timestamp()))*1000))::double precision AS wait_ms
     FROM unnest($1::text[]) AS names(name)
     CROSS JOIN LATERAL (
       SELECT retry_at FROM outbox_dead_letters
       WHERE consumer=name AND retry_at IS NOT NULL ORDER BY retry_at,id LIMIT 1
     ) next`,
    [names],
  );
  return rows;
}

export async function readPendingConsumers(db: Connection, names: string[]) {
  if (!names.length) return [];
  const { rows } = await db.query<{ name: string }>(
    `SELECT name FROM unnest($1::text[]) AS names(name)
     JOIN outbox_consumers c ON c.consumer=name
     WHERE (c.retry_at IS NULL OR c.retry_at<=statement_timestamp())
       AND EXISTS (SELECT FROM outbox_events e
         WHERE (e.writer_xid,e.position)>(c.writer_xid,c.position)
           AND e.writer_xid < pg_snapshot_xmin(pg_current_snapshot())
           AND (c.start_snapshot IS NULL OR NOT pg_visible_in_snapshot(e.writer_xid,c.start_snapshot)))`,
    [names],
  );
  return rows.map(({ name }) => name);
}

export async function pruneOutbox(
  pool: Connection,
  staleMs: number,
  days: number,
  letterDays: number,
  maintenanceMs: number,
) {
  const consumers = await pool.query(
    `WITH stale AS MATERIALIZED (
       SELECT consumer FROM outbox_consumers
       WHERE last_seen_at < now()-$1 * interval '1 millisecond'
       ORDER BY last_seen_at,consumer LIMIT 1000 FOR UPDATE SKIP LOCKED
     )
     DELETE FROM outbox_consumers WHERE consumer IN (
       SELECT consumer FROM stale
       WHERE pg_try_advisory_xact_lock(hashtextextended(consumer,$2))
         AND pg_try_advisory_xact_lock(hashtextextended(consumer,$3)))`,
    [staleMs, lockSeeds.live, lockSeeds.replay],
  );
  const events = await pool.query(
    `DELETE FROM outbox_events WHERE position IN (
       SELECT e.position FROM outbox_events e
       WHERE created_at < now()-$1 * interval '1 day'
         AND writer_xid < pg_snapshot_xmin(pg_current_snapshot())
         AND NOT EXISTS (SELECT FROM outbox_consumers c
           WHERE (c.writer_xid,c.position)<(e.writer_xid,e.position)
             AND (c.start_snapshot IS NULL OR NOT pg_visible_in_snapshot(e.writer_xid,c.start_snapshot)))
       ORDER BY created_at,position LIMIT 1000 FOR UPDATE SKIP LOCKED)`,
    [days],
  );
  const letters = await pool.query(
    `DELETE FROM outbox_dead_letters WHERE id IN (
       SELECT id FROM outbox_dead_letters
       WHERE failed_at < now()-$1 * interval '1 day'
         AND (retry_at IS NULL OR (
           retry_at < now()-$1 * interval '1 day'
           AND pg_try_advisory_xact_lock(hashtextextended(consumer,$2))))
       ORDER BY failed_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED)`,
    [letterDays, lockSeeds.replay],
  );
  return [consumers, events, letters].some(({ rowCount }) => rowCount === 1000)
    ? 0
    : maintenanceMs;
}
