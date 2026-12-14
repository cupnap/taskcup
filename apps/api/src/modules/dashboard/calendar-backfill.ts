import { Inject, Injectable, Logger } from '@nestjs/common';
import { backfillWork, Database, registerBackfill } from '../../core';
import { TransferWorker } from '../../core/transfer-worker';

export const calendarUpdatesBackfill = 'dashboard.calendar_updates';

registerBackfill({
  name: calendarUpdatesBackfill,
  touches: ['dashboard_calendar_updates'],
  locksIssues: true,
  async fill(client, after, size) {
    // A worker can claim the logged cursor before the recovery poll runs.
    // The marker and rows disappear together when PostgreSQL loses the cache.
    const retained = !after || (await client.query(
      'SELECT FROM dashboard_calendar_projection_ready',
    )).rowCount === 1;
    // Lock the source until the projection is copied. A concurrent edit then
    // either precedes the copy or changes the projection via the trigger.
    const {rows: [result]} = await client.query<{lastId: string | null; count: number}>(
      `WITH batch AS MATERIALIZED (
         SELECT id,project_id,(updated_at AT TIME ZONE 'UTC')::date AS utc_day FROM issues
         WHERE ($1::uuid IS NULL OR id>$1) AND deleted_at IS NULL AND archived_at IS NULL
         ORDER BY id LIMIT $2 FOR SHARE
       ), copied AS (
         INSERT INTO dashboard_calendar_updates(issue_id,project_id,utc_day) SELECT id,project_id,utc_day FROM batch
         ON CONFLICT (project_id,utc_day,issue_id) DO NOTHING
         RETURNING issue_id
       )
       SELECT (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS "lastId",(SELECT count(*) FROM batch)::int AS count`,
      [retained ? after : null, size],
    );
    await client.query(`INSERT INTO dashboard_calendar_projection_ready(complete) VALUES ($1)
      ON CONFLICT (singleton) DO UPDATE SET complete=excluded.complete`, [result!.count < size]);
    return result!;
  },
});

@Injectable()
export class CalendarProjectionRecovery extends TransferWorker {
  constructor(@Inject(Database) private readonly db: Database) {
    super({busyMs: 1000, idleMs: 5000});
  }

  protected transferFailed() {
    Logger.warn('Calendar projection recovery check failed', CalendarProjectionRecovery.name);
  }

  protected async transferBatch() {
    await this.restart();
    return false;
  }

  async restart() {
    const {rowCount} = await this.db.pool.query(
      `UPDATE core_backfills SET last_id=NULL,completed_at=NULL,updated_at=now()
       WHERE name=(SELECT name FROM core_backfills
         WHERE name=$1 AND (completed_at IS NOT NULL OR last_id IS NOT NULL)
           AND NOT EXISTS (SELECT FROM dashboard_calendar_projection_ready)
         FOR UPDATE SKIP LOCKED)`, [calendarUpdatesBackfill],
    );
    if (rowCount) this.db.wakeWork(backfillWork);
    return rowCount === 1;
  }
}
