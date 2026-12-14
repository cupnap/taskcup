import {Inject, Injectable} from '@nestjs/common';
import {tokenAllows, type Actor, type IssueExportJob, type SearchExportInput} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database, resourceNotFound} from '../../core';
import {IssueItemTransferQueue} from '../../core/issue-transfer-items';
import {queryPage} from '../../core/pagination';
import {queueCredential, type QueuedCredential} from '../../core/queued-actor';
import {queuedExportActor} from './credential';
import {IssueExports} from './service';
import type {ExportLayout} from './service';
import {readExportSettings} from './settings';

export type ExportJobRow = {
  id: string;
  actor_id: string;
  credential: QueuedCredential;
  request: SearchExportInput;
  state: IssueExportJob['state'];
  total: number | null;
  processed: number;
  attempts: number;
  created_at: Date;
  expires_at: Date | null;
  error_code: string | null;
  layout: ExportLayout | null;
  filename: string | null;
  staged_bytes: string;
  file_bytes: string;
  rendered_batches: number;
  widths: Record<string, number>;
  assembly_pending: boolean;
  assembly_id: string | null;
};
const table = 'issue_export_jobs';
const owned = "actor_id=$1 AND ($2::uuid IS NULL OR credential->>'tokenId'=$2::text)";
export const missingExportJob = resourceNotFound;
export const exportJobPath = (id: string) => '/api/export/jobs/' + id + '/file';

function status(row: ExportJobRow): IssueExportJob {
  const expiresAt = row.expires_at?.toISOString() ?? null;
  return {
    id: row.id, format: row.request.format, state: row.state, total: row.total, processed: row.processed,
    createdAt: row.created_at.toISOString(), expiresAt, errorCode: row.error_code,
    downloadUrl: row.state === 'completed' && expiresAt && Date.parse(expiresAt) > Date.now() ? exportJobPath(row.id) : null,
  };
}

@Injectable()
export class ExportJobs {
  readonly queue: IssueItemTransferQueue;
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(IssueExports) private readonly exports: IssueExports,
    @Inject(AccessService) private readonly access: AccessService,
  ) {
    this.queue = new IssueItemTransferQueue(db, {
      table, owners: 'issue_export_owners', dispatchSequence: 'issue_export_dispatch_order',
      lock: 'export.jobs', quota: 3, quotaCode: 'EXPORT_JOB_LIMIT',
      quotaMessage: 'You can have up to 3 active exports. Wait for one to finish or cancel it.',
      // The values and their ACL dependencies must come from the same batch snapshot.
      repeatableRead: true,
    });
  }

  async enqueue(actor: Actor, input: SearchExportInput, signal: AbortSignal) {
    await this.exports.validateJob(actor, input, signal);
    return this.db.transaction(async tx => {
      const credential = queueCredential(actor);
      await this.currentActor(tx.client, actor.id, credential, true);
      await this.queue.admit(tx, actor.id);
      const {rows: [row]} = await tx.client.query<ExportJobRow>(
        'INSERT INTO issue_export_jobs(actor_id,credential,request) VALUES ($1,$2,$3) RETURNING *',
        [actor.id, credential, input],
      );
      return status(row!);
    });
  }

  async currentActor(client: Pick<PoolClient, 'query'>, ownerId: string, credential: QueuedCredential, mutation = false) {
    const actor = await queuedExportActor(client, ownerId, credential);
    if (!tokenAllows(actor, 'export.jobs', mutation) || !await this.access.can(actor, 'export.jobs', {}, client, 'read'))
      throw new ApiError(403, 'FORBIDDEN', 'Export permission changed');
    return actor;
  }

  async list(actor: Actor, page: {limit: number; cursor?: string}) {
    const result = await queryPage<ExportJobRow>(this.db, {
      sql: 'SELECT * FROM issue_export_jobs WHERE ' + owned, values: this.owner(actor),
    }, page, {keys: [{column: 'created_at', direction: 'desc'}], id: {column: 'id', direction: 'desc'}});
    return {...result, items: result.items.map(status)};
  }

  async read(actor: Actor, id: string) {
    return status(await this.own(this.db.pool, actor, id));
  }

  private owner(actor: Actor) {
    return [actor.id, actor.token?.id ?? null];
  }

  async own(client: Pick<PoolClient, 'query'>, actor: Actor, id: string, lock = false) {
    const {rows: [row]} = await client.query<ExportJobRow>(
      'SELECT * FROM issue_export_jobs WHERE ' + owned + ' AND id=$3' + (lock ? ' FOR UPDATE' : ''), [...this.owner(actor), id],
    );
    if (!row) throw missingExportJob();
    return row;
  }

  async assertStorageQuota(client: PoolClient, actorId: string, bytes: number) {
    // Updating the owner row also fences jobs already in repeatable-read
    // transactions. They retry rather than charging against a stale total.
    await client.query('UPDATE issue_export_owners SET last_dispatch=last_dispatch WHERE actor_id=$1', [actorId]);
    const {maxFilesPerOwner, maxBytesPerOwner} = await readExportSettings(client);
    const {rows: [used]} = await client.query<{files: number; bytes: string}>(`
      SELECT count(*)::int AS files,coalesce(sum(file_bytes),0) AS bytes FROM issue_export_jobs
      WHERE actor_id=$1 AND state='completed' AND expires_at>statement_timestamp()`, [actorId]);
    if (used!.files >= maxFilesPerOwner || Number(used!.bytes) + bytes > maxBytesPerOwner)
      throw new ApiError(422, 'EXPORT_STORAGE_LIMIT', 'Export storage is full. Delete a previous export or wait for it to expire.');
  }

  async invalidate(id: string) {
    await this.db.transaction(async ({client}) => {
      const result = await client.query(`
        UPDATE issue_export_jobs SET state='failed',error_code='EXPORT_ACCESS_CHANGED',expires_at=NULL,
          file_bytes=0,updated_at=clock_timestamp()
        WHERE id=$1 AND state='completed' AND expires_at>statement_timestamp()`, [id]);
      if (result.rowCount) await discardExportData(client, id);
    });
  }

  async cancel(actor: Actor, id: string) {
    return this.db.transaction(async ({client}) => {
      const job = await this.own(client, actor, id, true);
      await this.currentActor(client, actor.id, queueCredential(actor), true);
      if (job.state !== 'queued' && job.state !== 'running' && job.state !== 'completed') return status(job);
      const {rows: [row]} = await client.query<ExportJobRow>(
        `UPDATE issue_export_jobs SET state='cancelled',expires_at=NULL,file_bytes=0,staged_bytes=0,
          assembly_id=NULL,assembly_pending=false,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`, [id],
      );
      await discardExportData(client, id);
      return status(row!);
    });
  }
}

export async function discardExportData(client: PoolClient, id: string) {
  await client.query('DELETE FROM issue_export_batches WHERE job_id=$1', [id]);
  await client.query('DELETE FROM issue_export_file_parts WHERE job_id=$1', [id]);
}

export async function purgeExpiredExportFiles(db: Database, limit: number) {
  const {rows: [result]} = await db.pool.query<{count: number}>(`
    WITH expired AS MATERIALIZED (
      SELECT id FROM issue_export_jobs WHERE state='completed' AND file_bytes>0 AND expires_at<=statement_timestamp()
      ORDER BY expires_at,id LIMIT $1 FOR UPDATE SKIP LOCKED
    ), cleared AS (
      UPDATE issue_export_jobs j SET file_bytes=0 FROM expired e WHERE j.id=e.id RETURNING j.id
    ), batches AS (
      DELETE FROM issue_export_batches b USING cleared c WHERE b.job_id=c.id
    ), parts AS (
      DELETE FROM issue_export_file_parts p USING cleared c WHERE p.job_id=c.id
    )
    SELECT count(*)::int FROM cleared`, [limit]);
  return result!.count;
}
