import {Inject, Injectable} from '@nestjs/common';
import {Database} from '../../core';
import {Retention} from '../../core/retention';
import {positiveSetting} from '../../core/token-admission';

@Injectable()
export class GoalUpdateRetention extends Retention {
  private readonly days = positiveSetting('GOAL_UPDATE_RETENTION_DAYS', 730);

  constructor(@Inject(Database) private readonly db: Database) { super(); }

  async purge() {
    let count = 0;
    for (const table of ['goal_status_updates', 'goal_history', 'goal_home_project_updates']) {
      const {rowCount} = await this.db.pool.query(`
        WITH expired AS (
          SELECT id FROM ${table} WHERE created_at<statement_timestamp()-$1*interval '1 day'
          ORDER BY created_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED
        ) DELETE FROM ${table} u USING expired e WHERE u.id=e.id`, [this.days]);
      count = Math.max(count, rowCount ?? 0);
    }
    const {rows:[scheduled]} = await this.db.pool.query<{count:number}>(`
      WITH old_jobs AS (
        SELECT id FROM goal_schedule_jobs WHERE state IN ('completed','failed') AND created_at<now()-interval '90 days'
        ORDER BY created_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED
      ), retired AS (
        DELETE FROM goal_schedule_jobs j USING old_jobs o WHERE j.id=o.id RETURNING 1
      ), old_notices AS (
        SELECT id FROM goal_schedule_notices WHERE period<current_date-90 ORDER BY period,id LIMIT 1000 FOR UPDATE SKIP LOCKED
      ), forgot AS (
        DELETE FROM goal_schedule_notices n USING old_notices o WHERE n.id=o.id RETURNING 1
      ), windows AS (
        DELETE FROM goal_schedule_windows WHERE period<current_date-90 RETURNING 1
      )
      SELECT greatest((SELECT count(*) FROM retired),(SELECT count(*) FROM forgot),(SELECT count(*) FROM windows))::int AS count`);
    count = Math.max(count, scheduled?.count ?? 0);
    return count;
  }
}
