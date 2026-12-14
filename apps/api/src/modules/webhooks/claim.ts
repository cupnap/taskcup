import type { Pool, PoolClient } from 'pg';
import type { DeliveryRecord } from './payload';
import { longRequestSlots, slotCeiling } from './admission';

type Claim = {job: DeliveryRecord; shortRequest: boolean};
export const webhookDeliveryWork = 'webhooks.delivery';

export async function inspectWebhookQueue(pool: Pool) {
  const {rows:[state]} = await pool.query<{waitMs:number|null}>(`
    SELECT CASE WHEN EXISTS (SELECT FROM webhook_deliveries WHERE status='running') THEN 0 ELSE
      (SELECT ceil((extract(epoch FROM min(head.available_at))-extract(epoch FROM statement_timestamp()))*1000)::float8
       FROM webhook_subscriptions s CROSS JOIN LATERAL (
         SELECT d.available_at FROM webhook_deliveries d
         WHERE d.subscription_id=s.id AND d.queue_generation=s.queue_generation AND d.ready AND d.status IN ('pending','retry')
         ORDER BY d.available_at,d.sequence LIMIT 1
       ) head WHERE s.state='active') END AS "waitMs"`);
  return state!.waitMs;
}

const inFlight = `WITH in_flight AS MATERIALIZED (
  SELECT subscription_id,count(*) AS count FROM webhook_deliveries WHERE status='running' GROUP BY subscription_id
), free AS MATERIALIZED (
  SELECT min(slot) AS first FROM webhook_claim_slots WHERE delivery_id IS NULL AND slot<=$1
)`;
const eligible = `s.state='active' AND coalesce(f.count,0)<$2 AND free.first<=${slotCeiling}`;
const due = `d.subscription_id=s.id AND d.queue_generation=s.queue_generation AND d.ready
  AND d.available_at<=statement_timestamp()`;

const recentWork = `${inFlight}
  SELECT work.id,s.id AS subscription_id FROM webhook_subscriptions s CROSS JOIN free
  LEFT JOIN in_flight f ON f.subscription_id=s.id
  CROSS JOIN LATERAL (
    SELECT d.id,d.created_at,d.sequence FROM webhook_deliveries d
    WHERE ${due} AND d.status='pending' AND d.created_at>=statement_timestamp()-interval '5 seconds'
    ORDER BY d.created_at DESC,d.sequence DESC LIMIT 1
  ) work WHERE ${eligible}
  ORDER BY work.created_at DESC,work.sequence DESC LIMIT 1 FOR UPDATE OF s SKIP LOCKED`;

const oldestWork = `${inFlight}
  SELECT work.id,s.id AS subscription_id FROM webhook_subscriptions s CROSS JOIN free
  LEFT JOIN in_flight f ON f.subscription_id=s.id
  CROSS JOIN LATERAL (
    SELECT d.id,d.available_at,d.sequence FROM webhook_deliveries d
    WHERE ${due} AND d.status IN ('pending','retry')
    ORDER BY d.available_at,d.sequence LIMIT 1
  ) work WHERE ${eligible}
  ORDER BY s.last_claimed_at NULLS FIRST,work.available_at,work.sequence LIMIT 1 FOR UPDATE OF s SKIP LOCKED`;

async function recoverAbandoned(client: PoolClient) {
  await client.query(
    `WITH lost AS (
       SELECT d.id,s.state,s.queue_generation FROM webhook_deliveries d JOIN webhook_subscriptions s ON s.id=d.subscription_id
       WHERE d.status='running' AND NOT EXISTS (
         SELECT FROM pg_stat_activity a WHERE a.pid=d.worker_pid AND a.backend_start<=d.started_at
       ) FOR UPDATE OF s,d SKIP LOCKED
     ), abandoned AS (
       UPDATE webhook_deliveries d
       SET status=CASE WHEN s.state='active' AND s.queue_generation=d.queue_generation THEN 'retry' ELSE 'cancelled' END,
           worker_pid=NULL,available_at=statement_timestamp(),error_code='WEBHOOK_INTERRUPTED',
           finished_at=CASE WHEN s.state<>'active' OR s.queue_generation<>d.queue_generation THEN statement_timestamp() END
       FROM lost s WHERE s.id=d.id RETURNING d.id,d.attempt_count
     )
     UPDATE webhook_attempts a SET finished_at=statement_timestamp(),error_code='WEBHOOK_INTERRUPTED'
     FROM abandoned d WHERE a.delivery_id=d.id AND a.number=d.attempt_count AND a.finished_at IS NULL`,
  );
}

// Each pump periodically serves the oldest ready delivery even during a burst of live events.
let nextLane = 0;
export async function claim(client: PoolClient, globalLimit: number, subscriptionLimit: number) {
  await client.query('BEGIN');
  try {
    await recoverAbandoned(client);
    const recentFirst = nextLane !== 0;
    const find = async (sql: string) => (await client.query<{id:string; subscription_id:string}>(
      sql,[globalLimit,subscriptionLimit],
    )).rows[0];
    const candidate = await find(recentFirst ? recentWork : oldestWork) ??
      await find(recentFirst ? oldestWork : recentWork);
    let claimed: Claim | undefined;
    if (candidate) {
      // Recheck occupancy after acquiring the subscription lock. Competing
      // subscriptions reserve distinct physical slots even on different replicas.
      const {rows:[slot]} = await client.query<{slot:number; short_request:boolean}>(
        `SELECT p.slot,p.slot>${longRequestSlots} AS short_request FROM webhook_claim_slots p,webhook_subscriptions s
         CROSS JOIN LATERAL (SELECT count(*) AS count FROM webhook_deliveries d
           WHERE d.subscription_id=s.id AND d.status='running') f
         WHERE s.id=$3 AND f.count<$2 AND p.delivery_id IS NULL AND p.slot<=${slotCeiling}
         ORDER BY short_request,p.slot DESC LIMIT 1 FOR UPDATE OF p SKIP LOCKED`,
        [globalLimit,subscriptionLimit,candidate.subscription_id],
      );
      if (slot) {
        const {rows} = await client.query<DeliveryRecord>(
          `UPDATE webhook_deliveries SET status='running',worker_pid=pg_backend_pid(),started_at=clock_timestamp()
           WHERE id=$1 AND ready AND status IN ('pending','retry') RETURNING *`, [candidate.id],
        );
        const job = rows[0];
        if (job) {
          await client.query('UPDATE webhook_claim_slots SET delivery_id=$1 WHERE slot=$2',[job.id,slot.slot]);
          await client.query('UPDATE webhook_subscriptions SET last_claimed_at=clock_timestamp() WHERE id=$1',[candidate.subscription_id]);
          claimed = {job,shortRequest:slot.short_request};
        }
      }
    }
    await client.query('COMMIT');
    if (claimed) nextLane = (nextLane+1)%4;
    return claimed;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}
