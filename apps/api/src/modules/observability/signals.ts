import type { Pool } from 'pg';
import type { ObservabilityHealth } from '@taskcup/shared';

const sampleLimit = 10000;
const queueSource = {
  outbox: {
    pending:`SELECT next.at FROM slowest c CROSS JOIN LATERAL (
      SELECT e.created_at AS at FROM outbox_events e WHERE (e.writer_xid,e.position)>(c.writer_xid,c.position)
        AND (c.start_snapshot IS NULL OR NOT pg_visible_in_snapshot(e.writer_xid,c.start_snapshot))
      ORDER BY e.writer_xid,e.position LIMIT ${sampleLimit}
    ) next`,
    failed:`SELECT 1 FROM outbox_dead_letters WHERE failed_at>=statement_timestamp()-interval '1 hour'`,
  },
  webhooks: {
    pending:`SELECT available_at AS at FROM webhook_deliveries WHERE status IN ('pending','retry')
      AND available_at<=statement_timestamp() ORDER BY available_at,sequence`,
    failed:`SELECT 1 FROM webhook_deliveries WHERE status='failed' AND finished_at>=statement_timestamp()-interval '1 hour'`,
  },
  mail: {
    pending:`SELECT available_at AS at FROM mail_delivery WHERE state IN ('queued','retry')
      AND available_at<=statement_timestamp() ORDER BY available_at,id`,
    failed:`SELECT 1 FROM mail_delivery WHERE state IN ('failed','uncertain') AND completed_at>=statement_timestamp()-interval '1 hour'`,
  },
  vcs: {
    pending:`SELECT received_at AS at FROM vcs_deliveries WHERE status='queued' ORDER BY received_at,id`,
    failed:`SELECT 1 FROM vcs_deliveries WHERE status='failed' AND processed_at>=statement_timestamp()-interval '1 hour'`,
  },
} satisfies Record<ObservabilityHealth['queues'][number]['name'],{pending:string;failed:string}>;

const queueSignals = `WITH slowest AS MATERIALIZED (
  SELECT writer_xid,position,start_snapshot FROM outbox_consumers
  WHERE last_seen_at>=statement_timestamp()-$1::bigint*interval '1 ms' ORDER BY writer_xid,position LIMIT 1
) ` + Object.entries(queueSource).map(([name,source]) => `SELECT '${name}' AS name,
    count(*)::int AS pending, greatest(0, extract(epoch FROM statement_timestamp()-min(at)))::float AS "oldestSeconds",
    (SELECT count(*)::int FROM (${source.failed} LIMIT ${sampleLimit}) errors) AS failed
  FROM (${source.pending} LIMIT ${sampleLimit}) pending`).join(' UNION ALL ');

export async function readQueues(pool: Pool, staleMs: number) {
  return (await pool.query<ObservabilityHealth['queues'][number]>(queueSignals,[staleMs])).rows;
}
