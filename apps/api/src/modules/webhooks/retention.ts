import { Inject, Injectable, Logger } from '@nestjs/common';
import { Database } from '../../core';
import { Retention } from '../../core/retention';
import { positiveSetting } from '../../core/token-admission';

const unreadyHead = `NOT d.ready AND d.status IN ('pending','retry')
  AND s.state='active' AND d.queue_generation=s.queue_generation
  AND NOT EXISTS (
    SELECT FROM unnest(d.issue_ids) i(id) JOIN webhook_stream_entries prior
      ON prior.subscription_id=d.subscription_id AND prior.issue_id=i.id AND prior.sequence<d.sequence
  )`;

@Injectable()
export class WebhookRetention extends Retention {
  private readonly logger = new Logger(WebhookRetention.name);
  private readonly days = positiveSetting('WEBHOOK_LOG_RETENTION_DAYS',30);

  constructor(@Inject(Database) private readonly db: Database) { super(); }

  async purge() {
    const restored = await this.restoreStreamHeads();
    // Finished deliveries can expire before outbox events which might still
    // be replayed. The separate key has the lifespan of the outbox event.
    const deliveries = await this.db.pool.query(
      `WITH expired AS (
         SELECT id FROM webhook_deliveries WHERE finished_at<statement_timestamp()-$1*interval '1 day'
         ORDER BY finished_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED
       ) DELETE FROM webhook_deliveries d USING expired e WHERE d.id=e.id`, [this.days],
    );
    const rotations = await this.db.pool.query(
      `WITH expired AS (
         SELECT id FROM webhook_subscriptions WHERE previous_secret_until<=statement_timestamp()
         ORDER BY previous_secret_until,id LIMIT 1000 FOR UPDATE SKIP LOCKED
       ), removed AS (
         DELETE FROM integration_secrets s USING expired e WHERE s.namespace='webhook' AND s.reference=e.id::text||':previous'
       )
       UPDATE webhook_subscriptions s SET previous_secret_until=NULL FROM expired e WHERE s.id=e.id`,
    );
    // Dynamic registrations can be renewed for 90 days after expiry. Lock the same
    // subscription row as renew before retiring it and cascading its delivery log.
    const dynamic = await this.db.pool.query(`WITH expired AS (
      SELECT id FROM webhook_subscriptions WHERE NOT oauth_auto_renew AND oauth_expires_at<statement_timestamp()-interval '90 days'
      ORDER BY oauth_expires_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED
    ) DELETE FROM webhook_subscriptions s USING expired e WHERE s.id=e.id`);
    const subscriptions = await this.db.pool.query(
      `WITH expired AS (
         SELECT s.id FROM webhook_subscriptions s WHERE deleted_at<statement_timestamp()-$1*interval '1 day'
           AND (s.oauth_gap_since IS NULL OR deleted_at<statement_timestamp()-interval '90 days')
           AND NOT EXISTS (SELECT FROM webhook_deliveries d WHERE d.subscription_id=s.id)
         ORDER BY deleted_at,s.id LIMIT 1000 FOR UPDATE SKIP LOCKED
       ) DELETE FROM webhook_subscriptions s USING expired e WHERE s.id=e.id`, [this.days],
    );
    // Deleting a project can cascade its subscriptions without going through
    // the management API. Remove credentials whose subscription no longer exists.
    const orphanSecrets = await this.db.pool.query(
      `WITH orphaned AS (
         SELECT s.reference FROM integration_secrets s WHERE s.namespace='webhook'
           AND NOT EXISTS (SELECT FROM webhook_subscriptions h WHERE h.id::text=split_part(s.reference,':',1))
         ORDER BY s.reference LIMIT 1000 FOR UPDATE SKIP LOCKED
       )
       DELETE FROM integration_secrets s USING orphaned o WHERE s.namespace='webhook' AND s.reference=o.reference`,
    );
    return Math.max(restored,...[deliveries,rotations,dynamic,subscriptions,orphanSecrets].map(result => result.rowCount ?? 0));
  }

  private async restoreStreamHeads() {
    const restored = await this.db.transaction(async ({client}) => {
      const {rows} = await client.query<{sequence:string}>(
        `WITH first_entries AS MATERIALIZED (
           SELECT min(sequence) AS sequence FROM webhook_stream_entries GROUP BY subscription_id,issue_id
         ), missing AS MATERIALIZED (
           SELECT DISTINCT d.sequence,d.subscription_id FROM first_entries h
           JOIN webhook_deliveries d USING (sequence) JOIN webhook_subscriptions s ON s.id=d.subscription_id
           WHERE ${unreadyHead} ORDER BY d.sequence LIMIT 1000
         ), locked AS MATERIALIZED (
           SELECT s.id FROM webhook_subscriptions s WHERE s.id IN (SELECT subscription_id FROM missing)
           ORDER BY s.id FOR UPDATE SKIP LOCKED
         )
         SELECT m.sequence FROM missing m JOIN locked s ON s.id=m.subscription_id`,
      );
      if (rows.length === 0) return 0;
      // Recheck predecessors with a fresh snapshot after locking subscriptions.
      const result = await client.query(
        `UPDATE webhook_deliveries d SET ready=true FROM webhook_subscriptions s
         WHERE d.sequence=ANY($1::bigint[]) AND s.id=d.subscription_id AND ${unreadyHead}`,
        [rows.map(row => row.sequence)],
      );
      return result.rowCount ?? 0;
    });
    if (restored > 0) this.logger.warn(`Restored ${restored} webhook stream head(s)`);
    return restored;
  }
}
