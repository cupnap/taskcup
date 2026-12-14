import { DiagnosticJobs } from '../../core/diagnostics/jobs';
import {
  Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy,
} from '@nestjs/common';
import { Database } from '../../core';
import { lockNotificationState, publishNotificationChange } from './delivery';

const batchSize = 1000;
const sweepPeriod = 60 * 60 * 1000;

@Injectable()
export class NotificationRetention implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly diagnostic: ReturnType<DiagnosticJobs['register']>;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;
  private readonly logger = new Logger(NotificationRetention.name);

  constructor(@Inject(Database) private readonly db: Database, @Inject(DiagnosticJobs) jobs: DiagnosticJobs) {
    this.diagnostic = jobs.register('notifications.cleanup');
  }

  onApplicationBootstrap() {
    this.schedule(0);
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
    this.diagnostic.remove();
  }

  private schedule(period: number) {
    if (this.stopped) return;
    this.diagnostic.schedule(period);
    this.timer = setTimeout(() => {
      this.running = this.diagnostic.track(()=>this.purge()).then(
        (more) => this.schedule(more ? 0 : sweepPeriod),
        (error: unknown) => {
          this.logger.warn(error instanceof Error ? error.message : 'Notification cleanup failed');
          this.schedule(sweepPeriod);
        },
      );
    }, period);
    this.timer.unref();
  }

  async purge() {
    return this.db.transaction(async (tx) => {
      const {client} = tx;
      const {rows: [lock]} = await client.query<{acquired: boolean}>(
        'SELECT pg_try_advisory_xact_lock(740700) AS acquired',
      );
      if (!lock?.acquired) return false;
      const {rows} = await client.query<{id: string; user_id: string}>(
        `SELECT id,user_id FROM notifications WHERE last_event_at < statement_timestamp()-interval '90 days'
         ORDER BY last_event_at,id LIMIT $1`, [batchSize],
      );
      if (rows.length) {
        await lockNotificationState(tx, [...new Set(rows.map(({user_id}) => user_id))]);
        const {rows: changed} = await client.query<{user_id: string}>(
          `WITH expired AS (
             DELETE FROM notifications
             WHERE id=ANY($1::uuid[]) AND last_event_at < statement_timestamp()-interval '90 days'
             RETURNING user_id,read_at
           ), unread AS (
             SELECT user_id,count(*)::int AS count FROM expired WHERE read_at IS NULL GROUP BY user_id
           )
           UPDATE notification_state s SET unread_count=s.unread_count-u.count FROM unread u
           WHERE s.user_id=u.user_id RETURNING s.user_id`, [rows.map(({id}) => id)],
        );
        publishNotificationChange(tx, changed.map(({user_id}) => user_id));
      }
      const receipts = await client.query(
        `WITH expired AS (
           SELECT e.id FROM notification_events e
           WHERE e.delivered_at < statement_timestamp()-interval '90 days'
             AND NOT EXISTS (SELECT 1 FROM notification_changes c WHERE c.event_id=e.id)
           ORDER BY e.delivered_at,e.id LIMIT $1
         ) DELETE FROM notification_events WHERE id IN (SELECT id FROM expired)`, [batchSize],
      );
      return rows.length === batchSize || receipts.rowCount === batchSize;
    });
  }
}
