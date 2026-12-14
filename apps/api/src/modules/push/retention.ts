import {Inject,Injectable} from '@nestjs/common';
import {Database} from '../../core';
import {Retention} from '../../core/retention';

@Injectable()
export class PushRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database) { super(); }

  async purge() {
    const {rowCount} = await this.db.pool.query(`
      WITH expired AS (
        SELECT id FROM push_deliveries WHERE expires_at<statement_timestamp()-interval '1 day'
        ORDER BY expires_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED
      )
      DELETE FROM push_deliveries d USING expired e WHERE d.id=e.id`);
    const tokens = await this.db.pool.query(`
      WITH expired AS (
        SELECT reference FROM push_vapid_cache WHERE expires_at<statement_timestamp()
        ORDER BY expires_at,reference LIMIT 1000 FOR UPDATE SKIP LOCKED
      ), removed AS (
        DELETE FROM push_vapid_cache c USING expired e WHERE c.reference=e.reference RETURNING c.reference
      )
      DELETE FROM integration_secrets s USING removed r WHERE s.namespace='push-vapid-token' AND s.reference=r.reference`);
    const drafts = await this.db.pool.query(`
      WITH expired AS (
        SELECT user_id,draft_id FROM push_draft_receipts WHERE issue_id IS NULL
          AND created_at<statement_timestamp()-interval '30 days'
        ORDER BY created_at,user_id,draft_id LIMIT 1000 FOR UPDATE SKIP LOCKED
      )
      DELETE FROM push_draft_receipts d USING expired e WHERE (d.user_id,d.draft_id)=(e.user_id,e.draft_id)`);
    const devices = await this.db.pool.query(`
      WITH expired AS (
        SELECT d.id FROM push_devices d JOIN sessions s ON s.id=d.session_id
        CROSS JOIN account_security_policy p WHERE NOT account_session_live(s,p)
        ORDER BY d.created_at,d.id LIMIT 1000 FOR UPDATE OF d SKIP LOCKED
      )
      DELETE FROM push_devices d USING expired e WHERE d.id=e.id`);
    return Math.max(rowCount??0,tokens.rowCount??0,drafts.rowCount??0,devices.rowCount??0);
  }
}
