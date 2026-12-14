import { Pool } from 'pg';
import { lockSeeds } from './claims';

const activeClaims = `
  FROM outbox_claims h
  JOIN pg_stat_activity a ON a.pid=h.backend_pid AND a.backend_start=h.backend_started_at
    AND a.datname=current_database()
  JOIN pg_locks l ON l.pid=a.pid AND l.database=a.datid
    AND l.locktype='advisory' AND l.mode='ExclusiveLock' AND l.granted AND l.objsubid=1
    AND ((l.classid::bigint << 32) | l.objid::bigint) =
      hashtextextended(h.consumer,CASE h.lane WHEN 'live' THEN ${lockSeeds.live} ELSE ${lockSeeds.replay} END)
`;

async function outboxStatus(pool: Pool) {
  const [consumers, holders, letters] = await Promise.all([
    pool.query(
      `SELECT c.consumer,c.writer_xid,c.position,c.last_seen_at,c.attempts,c.retry_at,
              lag.pending_events,extract(epoch FROM now()-lag.oldest_event)::bigint AS oldest_pending_seconds,
              (SELECT count(*) FROM outbox_dead_letters d WHERE d.consumer=c.consumer) AS dead_letters
       FROM outbox_consumers c
       CROSS JOIN LATERAL (
         SELECT count(*) AS pending_events,min(created_at) AS oldest_event
         FROM outbox_events e WHERE (e.writer_xid,e.position)>(c.writer_xid,c.position)
           AND (c.start_snapshot IS NULL OR NOT pg_visible_in_snapshot(e.writer_xid,c.start_snapshot))
       ) lag ORDER BY c.consumer`,
    ),
    pool.query(
      `SELECT h.consumer,h.lane,h.backend_pid,h.replica,h.acquired_at,h.event_id
       ${activeClaims} ORDER BY h.consumer,h.lane`,
    ),
    pool.query(
      `SELECT id,consumer,event_id,type,attempts,error,failed_at,retry_at,retry_attempts
       FROM outbox_dead_letters ORDER BY failed_at DESC,id DESC LIMIT 100`,
    ),
  ]);
  console.log('Durable subscribers');
  console.table(consumers.rows);
  console.log('Active delivery sessions');
  console.table(holders.rows);
  console.log('Dead letters (latest 100)');
  console.table(letters.rows);
}

async function releaseOutbox(pool: Pool, subscriber: string) {
  // Hold each claim until termination so its backend cannot return to the pool.
  const { rows } = await pool.query<{
    backend_pid: number;
    terminated: boolean;
  }>(
    `WITH holders AS MATERIALIZED (
       SELECT h.backend_pid ${activeClaims}
       WHERE h.consumer=$1 FOR UPDATE OF h
     ) SELECT backend_pid,pg_terminate_backend(backend_pid,5000) AS terminated FROM holders`,
    [subscriber],
  );
  if (!rows.length) {
    const known = await pool.query(
      'SELECT 1 FROM outbox_consumers WHERE consumer=$1',
      [subscriber],
    );
    if (!known.rowCount)
      throw Error('Unknown durable subscriber: ' + subscriber);
    throw Error('No active delivery session for ' + subscriber);
  }
  for (const { backend_pid, terminated } of rows) {
    if (terminated) console.log('Terminated outbox backend ' + backend_pid);
  }
  const failed = rows.filter(({ terminated }) => !terminated);
  if (failed.length)
    throw Error(
      'Could not terminate outbox backend(s): ' +
        failed.map(({ backend_pid }) => backend_pid).join(', '),
    );
}

export async function runOutboxCommand(command: string | undefined) {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 3000,
    statement_timeout: 15000,
  });
  try {
    switch (command) {
      case 'status':
        await outboxStatus(pool);
        break;
      case 'release': {
        const subscriber = process.env.SUBSCRIBER;
        if (!subscriber?.trim()) throw Error('SUBSCRIBER is required');
        await releaseOutbox(pool, subscriber);
        break;
      }
      case 'retry': {
        const id = process.env.ID;
        if (
          !id ||
          !/^[1-9]\d{0,18}$/.test(id) ||
          BigInt(id) > 9223372036854775807n
        )
          throw Error('ID must be a positive bigint');
        const result = await pool.query(
          `UPDATE outbox_dead_letters SET retry_at=coalesce(retry_at,statement_timestamp())
           WHERE id=$1`,
          [id],
        );
        if (!result.rowCount) throw Error('Dead letter ' + id + ' not found');
        console.log('Retry requested for dead letter ' + id);
        break;
      }
      case 'retry-all': {
        const subscriber = process.env.SUBSCRIBER;
        if (!subscriber?.trim()) throw Error('SUBSCRIBER is required');
        const {
          rows: [result],
        } = await pool.query<{ queued: string }>(
          `WITH known AS (SELECT consumer FROM outbox_consumers WHERE consumer=$1),
           queued AS (
             UPDATE outbox_dead_letters SET retry_at=statement_timestamp()
             WHERE consumer=(SELECT consumer FROM known) AND retry_at IS NULL RETURNING id
           ) SELECT (SELECT count(*) FROM queued) AS queued FROM known`,
          [subscriber],
        );
        if (!result) throw Error('Unknown durable subscriber: ' + subscriber);
        console.log('Dead letters queued: ' + result.queued);
        break;
      }
      default:
        throw Error('Expected status, release, retry or retry-all');
    }
  } finally {
    await pool.end();
  }
}
