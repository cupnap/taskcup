import {Inject, Injectable, Logger} from '@nestjs/common';
import { backfillWork, Database, registerBackfill } from '../../core';
import { TransferWorker } from '../../core/transfer-worker';

export const boardIssueCountsBackfill = 'boards.overview_counts';

registerBackfill({
  name: boardIssueCountsBackfill,
  touches: ['board_issue_counts'],
  async fill(client, after, size) {
    const {rows: [result]} = await client.query<{last: string | null; count: number}>(
      `WITH batch AS MATERIALIZED (
         SELECT * FROM issues WHERE id>coalesce($1::uuid,'00000000-0000-0000-0000-000000000000')
         ORDER BY id LIMIT $2 FOR SHARE
       ), initialized AS (
         INSERT INTO board_issue_count_initialized SELECT id FROM batch
         ON CONFLICT DO NOTHING RETURNING issue_id
       )
       SELECT (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS last,(SELECT count(*) FROM batch)::int AS count,
         board_apply_issue_count_deltas((SELECT array_agg(board_issue_count_change(ROW(i.*)::issues,1)) FROM batch i
           JOIN initialized d ON d.issue_id=i.id WHERE i.deleted_at IS NULL AND i.archived_at IS NULL))`,
      [after, size],
    );
    // The state row commits with each portion: a lost row means lost counters.
    await client.query(
      `INSERT INTO board_issue_count_ready(complete) VALUES ($1) ON CONFLICT (singleton) DO UPDATE SET complete=excluded.complete`,
      [result!.count < size],
    );
    return {lastId: result!.last, count: result!.count};
  },
});

// After crash recovery or a failover the unlogged counters are empty while the
// backfill keeps its logged cursor or completion. Restart it from the
// beginning; receipts written meanwhile keep the edits made since counted once.
@Injectable()
export class BoardCountRecovery extends TransferWorker {
  constructor(@Inject(Database) private readonly db: Database) {
    super({busyMs: 1000, idleMs: 5000});
  }

  protected transferFailed() {
    Logger.warn('Board counter recovery check failed', BoardCountRecovery.name);
  }

  protected async transferBatch() {
    await this.restart();
    return false;
  }

  async restart() {
    const {rowCount} = await this.db.pool.query(
      `UPDATE core_backfills SET last_id=NULL,completed_at=NULL,updated_at=now()
       WHERE name=$1 AND (completed_at IS NOT NULL OR last_id IS NOT NULL)
         AND NOT EXISTS (SELECT FROM board_issue_count_ready)`,
      [boardIssueCountsBackfill],
    );
    if (rowCount) this.db.wakeWork(backfillWork);
    return rowCount === 1;
  }
}
