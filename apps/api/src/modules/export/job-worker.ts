import {Inject, Injectable, Logger} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import type {FileHandle} from 'node:fs/promises';
import {Readable} from 'node:stream';
import type {PoolClient} from 'pg';
import {ApiError, Database, wakeWorkOnCommit, type Transaction} from '../../core';
import {IssueItemTransferWorker, type IssueTransferItemResult} from '../../core/issue-transfer-items';
import {retryIssueTransfer} from '../../core/issue-transfer';
import {TaskRetention} from '../../core/task-retention';
import {TransferWorker} from '../../core/transfer-worker';
import {notifyExportOwner} from '../notifications';
import {exportFileLimit, maxExportBytes, packageExport} from './files';
import {serializeExport} from './formats';
import {compressPart, decompress, flatJobFormat, flatJobRecords, listWidths, readRecords, stageRecords} from './job-content';
import {discardExportData, ExportJobs, purgeExpiredExportFiles, type ExportJobRow} from './jobs';
import {pdfFormat} from './pdf-drawing';
import {IssueExports, type ExportRecord} from './service';

type Batch = {position: number; issue_ids: string[]; data: Buffer | null; last: boolean};
const table = 'issue_export_jobs';
const exportExpiryWork = 'issue-export.expiry';
const chunkSize = 1024 * 1024;
const assemblySlots = 2;
const assemblyLease = "clock_timestamp()+interval '20 seconds'";
const interrupted = new Error('Export assembly interrupted');
const failedCodes = new Set([
  'TQL_EXPORT_LIMIT', 'EXPORT_FILE_LIMIT', 'POLICIES_EXPORT_DENIED', 'NOT_FOUND', 'TQL_INVALID', 'UNAUTHENTICATED', 'FORBIDDEN',
  'EXPORT_ACCESS_CHANGED', 'EXPORT_STORAGE_LIMIT', 'EXPORT_CELL_LIMIT', 'EXPORT_COLUMN_LIMIT',
]);

export async function* exportParts(client: Pick<PoolClient, 'query'>, id: string, draft = false) {
  let position = -1;
  for (;;) {
    const {rows: [part]} = await client.query<{position: number; bytes: Buffer}>(
      'SELECT position,bytes FROM issue_export_file_parts WHERE job_id=$1 AND draft=$2 AND position>$3 ORDER BY position LIMIT 1',
      [id, draft, position],
    );
    if (!part) return;
    position = part.position;
    yield part.bytes;
  }
}

@Injectable()
export class ExportJobRetention extends TaskRetention {
  constructor(@Inject(Database) private readonly exportsDb: Database) {
    super(exportsDb, {table, setting: 'ISSUE_EXPORT_JOB_RETENTION_DAYS', days: 1});
  }

  override async purge() {
    await purgeExpiredExportFiles(this.exportsDb, this.batchSize);
    return super.purge();
  }
}

@Injectable()
export class ExportFileExpiry extends TransferWorker {
  constructor(@Inject(Database) private readonly db: Database) {
    super({busyMs: 0, idleMs: 1000, maxIdleMs: 5000, wakeOn:{db,queue:exportExpiryWork}});
  }

  protected async transferBatch() {
    const {rows:[next]} = await this.db.pool.query<{waitMs:number}>(`
      SELECT ceil((extract(epoch FROM expires_at)-extract(epoch FROM statement_timestamp()))*1000)::float8 AS "waitMs"
      FROM issue_export_jobs WHERE state='completed' AND file_bytes>0 AND expires_at IS NOT NULL
      ORDER BY expires_at,id LIMIT 1`);
    if (!next) return false;
    if (next.waitMs>0) return {idleUntil:Math.min(next.waitMs,3000)};
    return await purgeExpiredExportFiles(this.db, 100) === 100;
  }

  protected transferFailed() {
    Logger.warn('Could not remove expired export files', ExportFileExpiry.name);
  }
}

@Injectable()
export class ExportJobWorker extends IssueItemTransferWorker<ExportJobRow> {
  private claimed?: ExportJobRow;
  private readonly assembling = new Map<string, Promise<void>>();

  constructor(
    @Inject(ExportJobs) private readonly jobs: ExportJobs,
    @Inject(Database) private readonly db: Database,
    @Inject(IssueExports) private readonly exports: IssueExports,
  ) {
    super(jobs.queue);
  }

  protected async transferBatch() {
    const worked = await super.transferBatch().catch((error: unknown) => {
      this.claimed = undefined;
      throw error;
    });
    const job = worked ? this.claimed : undefined;
    this.claimed = undefined;
    if (!job) return worked;
    if (this.transferSignal.aborted) await this.releaseAssembly(this.db.pool, job);
    else this.assembling.set(job.id, this.assemble(job)
      .catch(() => Logger.warn('Could not finalize a work item export', ExportJobWorker.name))
      .finally(() => this.assembling.delete(job.id)));
    return worked;
  }

  async onModuleDestroy() {
    await super.onModuleDestroy();
    await Promise.all(this.assembling.values());
  }

  protected async runItem(tx: Transaction, job: ExportJobRow) {
    this.claimed = undefined;
    const {client} = tx;
    const actor = await this.jobs.currentActor(client, job.actor_id, job.credential);
    if (job.total === null) {
      const {total, layout} = await this.exports.initializeJob(client, actor, job.request, job.id);
      await client.query(`UPDATE issue_export_jobs SET state='running', total=$2,layout=$3,attempts=0,
        updated_at=clock_timestamp() WHERE id=$1`, [job.id, total, layout]);
    } else if (job.processed < job.total) {
      const {rows: [batch]} = await client.query<Batch>(`
        SELECT position,issue_ids FROM issue_export_batches
        WHERE job_id=$1 AND access_manifest IS NULL ORDER BY position LIMIT 1`, [job.id]);
      const {records, manifest} = await this.exports.jobRows(client, actor, job.request, job.layout!, batch!.issue_ids);
      const data = await stageRecords(records, job.request.format);
      if (Number(job.staged_bytes) + data.length > maxExportBytes) throw exportFileLimit();
      await client.query('UPDATE issue_export_batches SET access_manifest=$3,data=$4 WHERE job_id=$1 AND position=$2',
        [job.id, batch!.position, manifest, data]);
      const widths = flatJobFormat(job.request) ? listWidths(job.widths, records) : job.widths;
      await client.query(`UPDATE issue_export_jobs SET processed=processed+$2,staged_bytes=staged_bytes+$3,
        widths=$4,attempts=0,updated_at=clock_timestamp() WHERE id=$1`, [job.id, records.length, data.length, widths]);
    } else if (job.assembly_pending || pdfFormat(job.request.format)) {
      await this.claimAssembly(client, job);
    } else {
      await this.render(tx, job);
    }
  }

  private async render(tx: Transaction, job: ExportJobRow) {
    const {client} = tx;
    const {rows: [batch]} = await client.query<Batch>(`
      SELECT b.position,b.data,NOT EXISTS(SELECT FROM issue_export_batches n
        WHERE n.job_id=b.job_id AND n.position>b.position) AS last
      FROM issue_export_batches b WHERE b.job_id=$1 AND b.position=$2`, [job.id, job.rendered_batches]);
    const records = batch?.data ? await readRecords(batch.data) : [];
    const {columns, scope, zone, language} = job.layout!;
    const data = flatJobFormat(job.request) ? flatJobRecords(columns, records, job.widths) : {columns, records};
    const first = job.rendered_batches === 0;
    const last = !batch || batch.last;
    const serializer = serializeExport(job.request.format, data.columns, language, zone, scope, undefined, first ? 0 : 1);
    const body = (data.records as ExportRecord[]).map(({row, document}) => serializer.row(row, document)).join('');
    const raw = Buffer.from((first ? serializer.start : '') + body + (last ? serializer.end : ''));
    const bytes = serializer.package ? await compressPart(raw) : raw;
    const totalBytes = Number(job.file_bytes) + bytes.length;
    if (totalBytes > maxExportBytes) throw exportFileLimit();
    if (bytes.length) await client.query(
      'INSERT INTO issue_export_file_parts(job_id,draft,position,bytes) VALUES ($1,$2,$3,$4)',
      [job.id, Boolean(serializer.package), job.rendered_batches, bytes]);
    await client.query('UPDATE issue_export_batches SET data=NULL WHERE job_id=$1 AND position=$2', [job.id, job.rendered_batches]);
    await client.query(`UPDATE issue_export_jobs SET rendered_batches=rendered_batches+1,file_bytes=file_bytes+$2,
      attempts=0,updated_at=clock_timestamp() WHERE id=$1`, [job.id, bytes.length]);
    if (!last) return;
    if (serializer.package) {
      await client.query('UPDATE issue_export_jobs SET assembly_pending=true WHERE id=$1', [job.id]);
      await this.claimAssembly(client, job);
    } else await this.complete(tx, job, totalBytes);
  }

  // PDF and ZIP writers run outside the dispatch transaction. The lease makes
  // a crashed assembly reclaimable while short batches keep serving other owners.
  private async claimAssembly(client: PoolClient, job: ExportJobRow) {
    const slot = this.assembling.size < assemblySlots && !this.assembling.has(job.id) && (await client.query<{held: boolean}>(`
      SELECT NOT EXISTS (
        SELECT FROM issue_export_jobs WHERE actor_id=$2 AND id<>$1::uuid AND state='running'
          AND assembly_id IS NOT NULL AND ready_at>clock_timestamp()
      ) AND pg_try_advisory_xact_lock(hashtextextended('taskcup:issue-export:assembly:' || $1,0)) AS held`,
    [job.id, job.actor_id])).rows[0]?.held;
    if (!slot) {
      await client.query(`UPDATE issue_export_jobs SET assembly_id=NULL,ready_at=clock_timestamp()+interval '250 ms'
        WHERE id=$1`, [job.id]);
      return;
    }
    const lease = randomUUID();
    await client.query(`UPDATE issue_export_jobs SET assembly_id=$2,ready_at=${assemblyLease} WHERE id=$1`, [job.id, lease]);
    this.claimed = {...job, assembly_id: lease};
  }

  private async renewAssembly(client: Pick<PoolClient, 'query'>, job: ExportJobRow) {
    if (this.transferSignal.aborted) throw interrupted;
    if (!(await client.query(`UPDATE issue_export_jobs SET ready_at=${assemblyLease}
      WHERE id=$1 AND assembly_id=$2 AND state='running'`, [job.id, job.assembly_id])).rowCount) throw interrupted;
  }

  private async releaseAssembly(client: Pick<PoolClient, 'query'>, job: ExportJobRow) {
    const {rowCount} = await client.query(`UPDATE issue_export_jobs SET assembly_id=NULL,ready_at=clock_timestamp()
      WHERE id=$1 AND assembly_id=$2 AND state='running'`, [job.id, job.assembly_id]);
    if (rowCount) wakeWorkOnCommit(client, 'issue_export_jobs');
  }

  private async assemble(job: ExportJobRow) {
    const {pool} = this.db;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.transferSignal]);
    let renewal: Promise<void> | undefined;
    const heartbeat = setInterval(() => {
      if (!renewal && !signal.aborted) renewal = this.renewAssembly(pool, job)
        .catch(() => controller.abort(interrupted)).finally(() => { renewal = undefined; });
    }, 5000);
    heartbeat.unref();
    try {
      await this.db.transaction(async ({client}) => {
        await this.renewAssembly(client, job);
        await client.query('DELETE FROM issue_export_file_parts WHERE job_id=$1 AND NOT draft', [job.id]);
      });
      const output = await this.assembleFile(job, signal);
      let size: number;
      try {
        size = (await output.stat()).size;
        await this.storeFile(job, output);
      } finally {
        await output.close();
      }
      await this.db.transaction(async tx => {
        await this.renewAssembly(tx.client, job);
        await this.jobs.currentActor(tx.client, job.actor_id, job.credential);
        await tx.client.query('DELETE FROM issue_export_file_parts WHERE job_id=$1 AND draft', [job.id]);
        await tx.client.query('UPDATE issue_export_batches SET data=NULL WHERE job_id=$1 AND data IS NOT NULL', [job.id]);
        await this.complete(tx, job, size);
      });
    } catch (error) {
      if (this.transferSignal.aborted || controller.signal.aborted) await this.releaseAssembly(pool, job);
      else if (error !== interrupted) await this.retryAssembly(job, error);
    } finally {
      clearInterval(heartbeat);
      await renewal;
    }
  }

  private async retryAssembly(job: ExportJobRow, error: unknown) {
    await this.db.transaction(async tx => {
      const {client} = tx;
      const live = await client.query(`SELECT id FROM issue_export_jobs
        WHERE id=$1 AND assembly_id=$2 AND state='running' FOR UPDATE`, [job.id, job.assembly_id]);
      if (!live.rowCount) return;
      const code = error instanceof ApiError ? (error.getResponse() as {error: {code: string}}).error.code : '';
      if (failedCodes.has(code) || job.attempts >= 5) {
        await this.recordItem(tx, job, {errorCode: code || 'EXPORT_JOB_FAILED', events: []});
      } else {
        await client.query('UPDATE issue_export_jobs SET assembly_id=NULL WHERE id=$1', [job.id]);
        await retryIssueTransfer(client, table, job.id, 15);
      }
    });
  }

  private async* stagedBatches(job: ExportJobRow, signal: AbortSignal) {
    const {pool} = this.db;
    let position = -1;
    for (;;) {
      signal.throwIfAborted();
      const {rows: [batch]} = await pool.query<Batch>(`
        SELECT position,data FROM issue_export_batches
        WHERE job_id=$1 AND position>$2 ORDER BY position LIMIT 1`, [job.id, position]);
      if (!batch) return;
      position = batch.position;
      yield await readRecords(batch.data!);
    }
  }

  private async assembleFile(job: ExportJobRow, signal: AbortSignal) {
    if (pdfFormat(job.request.format)) return (await this.exports.renderJobPdf(job.request, job.layout!,
      this.stagedBatches(job, signal), signal)).file;
    const {columns, language, scope, zone} = job.layout!;
    const template = serializeExport(job.request.format, columns, language, zone, scope).package!;
    const parts = exportParts(this.db.pool, job.id, true);
    async function* document() {
      for await (const bytes of parts) {
        signal.throwIfAborted();
        yield await decompress(bytes);
      }
    }
    return packageExport(Readable.from(document(), {objectMode: false}), template.path, template.parts, signal);
  }

  private async storeFile(job: ExportJobRow, file: FileHandle) {
    const {pool} = this.db;
    const stream = file.createReadStream({start: 0, highWaterMark: chunkSize, autoClose: false});
    let position = 0;
    try {
      for await (const bytes of stream) {
        if (this.transferSignal.aborted) throw interrupted;
        const saved = await pool.query(`WITH current AS MATERIALIZED (
            SELECT id FROM issue_export_jobs WHERE id=$1 AND assembly_id=$2 AND state='running' FOR UPDATE
          ) INSERT INTO issue_export_file_parts(job_id,position,bytes) SELECT id,$3,$4 FROM current`,
        [job.id, job.assembly_id, position++, bytes]);
        if (!saved.rowCount) throw interrupted;
      }
    } finally {
      stream.destroy();
    }
  }

  private async complete(tx: Transaction, job: ExportJobRow, bytes: number) {
    await this.jobs.assertStorageQuota(tx.client, job.actor_id, bytes);
    const filename = job.layout!.scope === 'partial' ? 'issues-partial' : 'issues';
    await tx.client.query(`UPDATE issue_export_jobs SET state='completed',filename=$2,assembly_id=NULL,assembly_pending=false,
      file_bytes=$3,staged_bytes=0,expires_at=statement_timestamp()+interval '1 day',updated_at=statement_timestamp() WHERE id=$1`,
    [job.id, filename, bytes]);
    wakeWorkOnCommit(tx.client,exportExpiryWork);
    await notifyExportOwner(tx, job.actor_id, job.id);
    tx.publish({type: 'export.job.ready', payload: {taskId: job.id}});
  }

  protected async recordItem(tx: Transaction, job: ExportJobRow, result: IssueTransferItemResult) {
    if (!result.errorCode) {
      for (const event of result.events) tx.publish(event);
      return;
    }
    const {client} = tx;
    const error = failedCodes.has(result.errorCode) ? result.errorCode : 'EXPORT_JOB_FAILED';
    await client.query(`UPDATE issue_export_jobs SET state='failed',error_code=$2,assembly_id=NULL,assembly_pending=false,
      file_bytes=0,staged_bytes=0,updated_at=clock_timestamp() WHERE id=$1`,
      [job.id, error]);
    await discardExportData(client, job.id);
  }
}
