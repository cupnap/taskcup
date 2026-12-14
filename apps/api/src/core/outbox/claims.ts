import type { Pool, PoolClient } from 'pg';

export const lockSeeds = { live: 834275, replay: 834276 } as const;
export type DeliveryLane = keyof typeof lockSeeds;

export type DeliverySession = {
  lane: DeliveryLane;
  closed: AbortSignal;
  claim(eventId: string): Promise<void>;
  discard(): void;
};
export const deliveryAbandoned = Error('Outbox delivery session closed');

export async function withDeliveryLock(
  pool: Pool,
  lane: DeliveryLane,
  idleMs: number,
  { consumer, replica, shutdown }: { consumer: string; replica: string; shutdown: AbortSignal },
  deliver: (client: PoolClient, session: DeliverySession) => Promise<number | undefined>,
) {
  const client = await pool.connect();
  let broken = false;
  const closed = new AbortController();
  const disconnect = () => {
    broken = true;
    closed.abort();
  };
  client.on('error', disconnect);
  client.on('end', disconnect);
  let locked = false;
  let claimed = false;
  const lock = [consumer, lockSeeds[lane]];
  try {
    // A session lock serializes replicas without pinning snapshot xmin while
    // application code runs. A broken session automatically loses its lock.
    const {
      rows: [acquisition],
    } = await client.query<{ locked: boolean; acquired_at: string }>(
      'SELECT pg_try_advisory_lock(hashtextextended($1,$2)) AS locked, clock_timestamp()::text AS acquired_at',
      lock,
    );
    locked = acquisition!.locked;
    if (!locked || shutdown.aborted) return idleMs;
    return await deliver(client, {
      lane,
      closed: closed.signal,
      claim: async (eventId) => {
        await client.query(
          `INSERT INTO outbox_claims(consumer,lane,backend_pid,backend_started_at,replica,acquired_at,event_id)
           SELECT $1,$2,pid,backend_start,$3,$4,$5 FROM pg_stat_activity WHERE pid=pg_backend_pid()
           ON CONFLICT (consumer,lane) DO UPDATE SET
             backend_pid=excluded.backend_pid,backend_started_at=excluded.backend_started_at,
             replica=excluded.replica,acquired_at=excluded.acquired_at,event_id=excluded.event_id`,
          [consumer, lane, replica, acquisition!.acquired_at, eventId],
        );
        claimed = true;
      },
      discard: () => {
        broken = true;
      },
    });
  } catch (error) {
    // Discarding the session rolls back any unfinished checkpoint and releases the lock.
    broken = true;
    if (error === deliveryAbandoned && shutdown.aborted) return idleMs;
    throw error;
  } finally {
    if (locked && !broken) {
      try {
        // Remove the claim before allowing the session to return to the pool.
        if (claimed)
          await client.query(
            'DELETE FROM outbox_claims WHERE consumer=$1 AND lane=$2',
            [consumer, lane],
          );
        await client.query(
          'SELECT pg_advisory_unlock(hashtextextended($1,$2))',
          lock,
        );
      } catch {
        broken = true;
      }
    }
    client.off('error', disconnect);
    client.off('end', disconnect);
    client.release(broken);
  }
}
