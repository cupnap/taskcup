import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { ObservabilityExport } from '@taskcup/shared';
import { BackgroundPoll } from '../../core/background-poll';
import { DiagnosticJobs } from '../../core/diagnostics/jobs';
import { Retention } from '../../core/retention';
import { positiveSetting } from '../../core/token-admission';
import type { Transaction } from '../../core';
import { formatCsvRow, type ExportCsvRow } from './csv';
import { exportVisibility } from './selection';
import { exportExpiryDays, ExportStore, observabilityExportWork, publishExport, type JobGrant } from './store';

const batchSize = 500;
const idleMs = 500;
// Leave room for foreground requests between consecutive snapshot writes.
const busyMs = 50;
const retries = 5;

type ScanJob = JobGrant & {
  id: string; state: 'queued' | 'running'; project_ids: string[]; since: Date | null;
  cursor: string | null; row_count: number; attempts: number; through: string;
};
type SnapshotRow = ExportCsvRow & {id:string; project_id:string; security_level_id:string | null};
const retryMatch = `id=$1 AND state=$2 AND cursor IS NOT DISTINCT FROM $3::uuid AND attempts=$4
  AND (lease_until IS NULL OR lease_until<=statement_timestamp())`;

@Injectable()
export class ExportWorker implements OnModuleInit, OnModuleDestroy {
  private readonly maxRows = positiveSetting('OBSERVABILITY_EXPORT_MAX_ROWS',1_000_000);
  private readonly job: ReturnType<DiagnosticJobs['register']>;
  private readonly poll: BackgroundPoll;
  private unwatch?: () => void;
  private worked = false;

  constructor(@Inject(ExportStore) private readonly store: ExportStore, @Inject(DiagnosticJobs) jobs: DiagnosticJobs) {
    this.job = jobs.register(observabilityExportWork);
    this.poll = new BackgroundPoll(() => this.tick(), {
      idle:{initialMs:idleMs,maxMs:2000},
      diagnostic:this.job,
      onError:() => {
        Logger.warn('Could not process a BI export batch','Diagnostics');
        return idleMs;
      },
    });
  }

  onModuleInit() {
    this.unwatch = this.store.db.onWork(observabilityExportWork,() => this.poll.wake());
    this.poll.start();
  }

  async onModuleDestroy() {
    this.unwatch?.();
    await this.poll.stop();
    this.job.remove();
  }

  private async tick() {
    if (!this.worked) {
      const {rows:[next]} = await this.store.db.pool.query<{waitMs:number|null}>(`
        SELECT ceil((extract(epoch FROM min(greatest(scheduled_at,lease_until)))
          -extract(epoch FROM statement_timestamp()))*1000)::float8 AS "waitMs"
        FROM observability_exports WHERE state IN ('queued','running')`);
      if (next!.waitMs===null) return 'idle' as const;
      if (next!.waitMs>0) return {idleUntil:next!.waitMs};
    }
    this.worked = false;
    this.worked = await this.advance();
    return this.worked ? busyMs : idleMs;
  }

  private async advance() {
    let attempted: ScanJob | undefined;
    try {
      return await this.store.db.transaction(async tx => {
        // A cluster-wide slot limits export load while each batch commits independently.
        const {rows:[slot]} = await tx.client.query<{held: boolean}>(
          "SELECT pg_try_advisory_xact_lock(hashtextextended('taskcup:observability:export',0)) AS held");
        if (!slot?.held) return false;
        const {rows:[job]} = await tx.client.query<ScanJob>(`
          SELECT id,owner_id,credential_id,state,project_ids,since,cursor,row_count::int,attempts,
            coalesce(started_at,statement_timestamp())::text AS through
          FROM observability_exports WHERE state IN ('queued','running') AND scheduled_at<=statement_timestamp()
            AND (lease_until IS NULL OR lease_until<=statement_timestamp())
          ORDER BY scheduled_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`);
        if (!job) return false;
        attempted = job;
        await this.batch(tx,job);
        return true;
      });
    } catch (error) {
      if (attempted) await this.retry(attempted);
      throw error;
    }
  }

  private async batch(tx: Transaction, job: ScanJob) {
    const actor = await this.store.liveReader(tx.client,job);
    if (!actor) {
      await this.fail(tx,job.id,'access');
      return;
    }
    // Seek on the existing primary key. The outer visibility query examines only this window;
    // a project with many hidden issues cannot turn a single batch into an unbounded rights scan.
    const raw = await tx.client.query<{id: string}>(`SELECT id FROM issues ${job.cursor === null ? '' : 'WHERE id>$2'}
      ORDER BY id LIMIT $1`,job.cursor === null ? [batchSize] : [batchSize,job.cursor]);
    const ids = raw.rows.map(row=>row.id);
    const scope = exportVisibility(this.store.access,actor,ids,job.project_ids);
    const through = scope.values.length + 1;
    const {rows} = await tx.client.query<SnapshotRow>(`SELECT i.id,i.project_id,i.security_level_id,
      p.key||'-'||i.number AS key,p.key AS project,i.title,i.description,
      t.name AS type,s.name AS status,s.category AS "statusCategory",priority.name AS priority,
      i.created_at AS "createdAt",i.updated_at AS "updatedAt",i.resolved_at AS "resolvedAt",
      i.due_date::text AS "dueDate",array_to_json(i.labels)::text AS labels
      ${scope.from} JOIN issue_types t ON t.id=i.type_id AND t.project_id=i.project_id
      JOIN issue_statuses s ON s.id=i.status_id AND s.project_id=i.project_id
      JOIN issue_priorities priority ON priority.id=i.priority_id
      ${scope.where}
      AND i.created_at<=$${through}::timestamptz AND ($${through+1}::timestamptz IS NULL OR i.updated_at>=$${through+1})`,
      [...scope.values,job.through,job.since]);
    if (job.row_count+rows.length > this.maxRows) {
      await this.fail(tx,job.id,'limit');
      return;
    }
    const added = await tx.client.query(`INSERT INTO observability_export_issues AS saved
      (export_id,issue_id,source_project_id,source_security_level_id,csv_row)
      SELECT $1,data.* FROM unnest($2::uuid[],$3::uuid[],$4::uuid[],$5::text[]) AS data
      ON CONFLICT (export_id,issue_id) DO UPDATE SET
        source_project_id=excluded.source_project_id,source_security_level_id=excluded.source_security_level_id,csv_row=excluded.csv_row
      WHERE saved.csv_row IS NULL`,[
        job.id,rows.map(row=>row.id),rows.map(row=>row.project_id),rows.map(row=>row.security_level_id),rows.map(formatCsvRow),
    ]);
    const state = ids.length === batchSize ? 'running' : 'completed';
    await tx.client.query(`UPDATE observability_exports SET state=$2,started_at=$3,cursor=$4,row_count=row_count+$5,
      attempts=0,lease_until=NULL,finished_at=CASE WHEN $2='completed' THEN clock_timestamp() END WHERE id=$1`,
      [job.id,state,job.through,ids.at(-1) ?? job.cursor,added.rowCount ?? 0]);
    if (state !== job.state) publishExport(tx,job.id,state);
  }

  private async fail(tx: Transaction, id: string, failure: NonNullable<ObservabilityExport['failure']>) {
    await tx.client.query(`UPDATE observability_exports SET state='failed',failure=$2,lease_until=NULL,
      finished_at=clock_timestamp() WHERE id=$1`,[id,failure]);
    publishExport(tx,id,'failed');
  }

  private retry(job: ScanJob) {
    return this.store.db.transaction(async tx => {
      const values = [job.id,job.state,job.cursor,job.attempts];
      if (job.attempts + 1 >= retries) {
        const result = await tx.client.query(`SELECT 1 FROM observability_exports WHERE ${retryMatch} FOR UPDATE`,values);
        if (result.rowCount) await this.fail(tx,job.id,'processing');
        return;
      }
      await tx.client.query(`UPDATE observability_exports SET attempts=attempts+1,
        lease_until=clock_timestamp()+$5*interval '1 second' WHERE ${retryMatch}`,[...values,2**job.attempts]);
    });
  }
}

@Injectable()
export class ExportRetention extends Retention {
  constructor(@Inject(ExportStore) private readonly store: ExportStore) { super(); }

  purge() {
    return this.store.db.transaction(async ({client}) => {
      const {rows:[job]} = await client.query<{id: string; expired: boolean}>(`WITH due AS (
        SELECT id,finished_at<statement_timestamp()-$1*interval '1 day' AS expired FROM observability_exports WHERE finished_at IS NOT NULL
          AND (finished_at<statement_timestamp()-$1*interval '1 day' OR (state IN ('cancelled','failed') AND EXISTS(
            SELECT FROM observability_export_issues i WHERE i.export_id=observability_exports.id)))
        ORDER BY finished_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
      ) SELECT * FROM due`,[exportExpiryDays]);
      if (!job) return 0;
      const removed = await client.query(`WITH page AS (
        SELECT issue_id FROM observability_export_issues WHERE export_id=$1 ORDER BY issue_id LIMIT 1000
      ) DELETE FROM observability_export_issues i USING page WHERE i.export_id=$1 AND i.issue_id=page.issue_id`,[job.id]);
      if (removed.rowCount !== 1000 && job.expired) await client.query('DELETE FROM observability_exports WHERE id=$1',[job.id]);
      // The common retention loop immediately continues while another job may remain due.
      return 1000;
    });
  }
}
