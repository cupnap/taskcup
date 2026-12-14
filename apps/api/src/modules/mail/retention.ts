import { Inject, Injectable } from '@nestjs/common';
import { Database } from '../../core';
import { Retention } from '../../core/retention';

@Injectable()
export class MailRetention extends Retention {
  constructor(@Inject(Database) private readonly db: Database) { super(); }

  async purge() {
    const results = await this.db.pool.query(`
      DELETE FROM mail_bulk_projections WHERE ctid=ANY(ARRAY(
        SELECT ctid FROM mail_bulk_projections
        WHERE staged_at<statement_timestamp()-interval '7 days'
        ORDER BY staged_at,source_id,event_id LIMIT 1000 FOR UPDATE SKIP LOCKED
      ));
      DELETE FROM mail_source_events WHERE event_id IN (
        SELECT s.event_id FROM mail_source_events s WHERE s.received_at<statement_timestamp()-interval '30 days'
          AND NOT EXISTS (SELECT 1 FROM mail_digest_items d WHERE d.source_id=s.digest_id) LIMIT 1000
      );
      DELETE FROM sso_domain_notices WHERE revision IN (
        SELECT revision FROM sso_domain_notices WHERE NOT pending AND changed_at<statement_timestamp()-interval '8 days'
          ORDER BY changed_at LIMIT 1000 FOR UPDATE SKIP LOCKED
      );
      DELETE FROM security_verification_limits WHERE bucket IN (
        SELECT bucket FROM security_verification_limits WHERE expires_at<=statement_timestamp()
        ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED
      );
      DELETE FROM token_verification_challenges WHERE session_id IN (
        SELECT session_id FROM token_verification_challenges WHERE expires_at<=statement_timestamp()
        ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED
      );
      DELETE FROM mail_delivery_workers WHERE id IN (
        SELECT id FROM mail_delivery_workers WHERE alive_until<statement_timestamp()-interval '1 minute'
        LIMIT 1000 FOR UPDATE SKIP LOCKED
      );
      DELETE FROM mail_delivery WHERE id IN (
        SELECT id FROM mail_delivery WHERE completed_at<clock_timestamp()-interval '90 days' LIMIT 1000
      );
      UPDATE mail_delivery SET state='failed',completed_at=clock_timestamp(),last_error=coalesce(last_error,'MAIL_QUEUE_EXPIRED')
      WHERE id IN (
        SELECT id FROM mail_delivery WHERE state IN ('queued','retry')
          AND coalesce(retry_requested_at,created_at)<statement_timestamp()-interval '7 days'
        ORDER BY created_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED
      );
    `);
    return Array.isArray(results) ? Math.max(...results.map(result => result.rowCount ?? 0)) : results.rowCount;
  }
}
