import {Database} from './database';
import {retentionDays} from './outbox/configuration';
import {Retention} from './retention';

type TaskRetentionOptions = {
  table: string;
  setting: string;
  days: number;
  retainsEvent?: string;
};

// Task-owned item tables use ON DELETE CASCADE. Expired tasks still needed by
// the outbox stay available for live delivery and dead-letter replays.
export abstract class TaskRetention extends Retention {
  protected readonly batchSize = 100;
  private readonly days: number;

  constructor(private readonly db: Database, private readonly options: TaskRetentionOptions) {
    super();
    this.days = retentionDays(options.setting,options.days);
  }

  async purge() {
    const {table,retainsEvent} = this.options;
    const result = await this.db.pool.query(
      `WITH expired AS (
         SELECT id FROM ${table} t
         WHERE state IN ('completed','cancelled','failed') AND updated_at<statement_timestamp()-$1*interval '1 day'
           ${retainsEvent ? `AND NOT EXISTS (
             SELECT 1 FROM outbox_events e WHERE e.type=$3 AND e.payload->>'taskId'=t.id::text
               AND EXISTS (
                 SELECT 1 FROM outbox_consumers c WHERE (c.writer_xid,c.position)<(e.writer_xid,e.position)
                   AND (c.start_snapshot IS NULL OR NOT pg_visible_in_snapshot(e.writer_xid,c.start_snapshot))
               )
           ) AND NOT EXISTS (
             SELECT 1 FROM outbox_dead_letters d WHERE d.type=$3 AND d.payload->>'taskId'=t.id::text
           )` : ''}
         ORDER BY updated_at,id LIMIT $2 FOR UPDATE OF t SKIP LOCKED
       )
       DELETE FROM ${table} t USING expired e WHERE e.id=t.id`,[this.days,this.batchSize,...(retainsEvent ? [retainsEvent] : [])],
    );
    return result.rowCount;
  }
}
