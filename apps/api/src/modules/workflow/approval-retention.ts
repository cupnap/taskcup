import {Inject, Injectable} from '@nestjs/common';
import {Database} from '../../core';
import {Retention} from '../../core/retention';
import {positiveSetting} from '../../core/token-admission';

@Injectable()
export class ApprovalRetention extends Retention {
  private readonly days = positiveSetting('WORKFLOW_APPROVAL_RETENTION_DAYS', 730);

  constructor(@Inject(Database) private readonly db: Database) { super(); }

  async purge() {
    const {rowCount} = await this.db.pool.query(`
      WITH expired AS (
        SELECT id FROM workflow_approval_rounds WHERE completed_at<statement_timestamp()-$1*interval '1 day'
        ORDER BY completed_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED
      ) DELETE FROM workflow_approval_rounds r USING expired e WHERE r.id=e.id`, [this.days]);
    return rowCount;
  }
}
