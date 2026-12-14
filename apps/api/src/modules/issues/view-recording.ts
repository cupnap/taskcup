import {Inject, Injectable, Logger, type OnModuleDestroy} from '@nestjs/common';
import {Database} from '../../core';

type View = {userId: string; issueId: string; at: Date};
const batchSize = 256;
const bufferLimit = 4096;
const retryWindow = 30_000;

@Injectable()
export class IssueViewRecording implements OnModuleDestroy {
  private pending = new Map<string, View>();
  private timer?: NodeJS.Timeout;
  private writing?: Promise<void>;
  private closing = false;

  constructor(@Inject(Database) private readonly db: Database) {}

  remember(userId: string, issueId: string) {
    if (this.closing) return;
    const key = userId + ':' + issueId;
    this.pending.delete(key);
    this.pending.set(key, {userId, issueId, at: new Date()});
    if (this.pending.size > bufferLimit) this.pending.delete(this.pending.keys().next().value!);
    this.schedule();
  }

  private schedule() {
    if (this.closing || this.timer || this.writing || !this.pending.size) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.writing = this.flush().finally(() => {
        this.writing = undefined;
        this.schedule();
      });
    }, 250);
    this.timer.unref();
  }

  private async flush() {
    const batch = [...this.pending.entries()].slice(0, batchSize);
    if (!batch.length) return;
    for (const [key] of batch) this.pending.delete(key);
    const rows = batch.map(([, row]) => row);
    try {
      await this.db.pool.query(`INSERT INTO query_issue_views(user_id,issue_id,viewed_at)
        SELECT u.id,i.id,v.at
        FROM unnest($1::uuid[],$2::uuid[],$3::timestamptz[]) AS v(user_id,issue_id,at)
        JOIN users u ON u.id=v.user_id AND u.active
        JOIN issues i ON i.id=v.issue_id AND i.deleted_at IS NULL
        ORDER BY u.id,i.id FOR KEY SHARE OF u,i
        ON CONFLICT(user_id,issue_id) DO UPDATE SET viewed_at=excluded.viewed_at
        WHERE query_issue_views.viewed_at<excluded.viewed_at`,
        [rows.map(row => row.userId), rows.map(row => row.issueId), rows.map(row => row.at)]);
    } catch {
      Logger.warn('Could not save recent issue views', IssueViewRecording.name);
      const retryAfter = Date.now() - retryWindow;
      for (const [key, row] of batch) {
        if (!this.closing && row.at.getTime() >= retryAfter && this.pending.size < bufferLimit && !this.pending.has(key))
          this.pending.set(key, row);
      }
    }
  }

  async onModuleDestroy() {
    this.closing = true;
    clearTimeout(this.timer);
    await this.writing;
    while (this.pending.size) await this.flush();
  }
}
