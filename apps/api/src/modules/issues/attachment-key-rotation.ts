import {
  Controller, Get, Inject, Injectable, Logger,
} from '@nestjs/common';
import { attachmentMaintenanceSchema } from '@taskcup/shared';
import { rm } from 'node:fs/promises';
import { Database, parse, Require } from '../../core';
import {TransferWorker} from '../../core/transfer-worker';
import { ApiQuery, ApiResponse } from '../../core/api-schema';
import { SecretKeys } from '../secrets';
import { attachmentKeyStatus, attachmentRotationWork } from './attachment-key-status';
import { AttachmentS3 } from './attachment-s3';
import { AttachmentStorage, storageMissing } from './attachment-storage';
import { emptyIssueQuery } from './scope';

type RotationJob = {
  id: string;
  blob_id: string;
  key_id: string | null;
  thumbnail_key_id: string | null;
  thumbnail_done: boolean;
  target: string | null;
  state: string | null;
  lease: string;
};
type Slot = 'key_id' | 'thumbnail_key_id';
const batchSize = 8;
const policy = `policy AS MATERIALIZED (SELECT rotation_target AS target FROM issue_attachment_settings WHERE singleton)`;
const keysToRotate = `CASE WHEN (SELECT target FROM policy)=$1 THEN $2::text[] ELSE '{}'::text[] END`;
const eligible = `a.sealed AND (a.key_id IS NULL OR a.key_id=ANY(${keysToRotate}) OR
  (a.thumbnail_done AND (a.thumbnail_key_id IS NULL OR a.thumbnail_key_id=ANY(${keysToRotate}))))`;

@Injectable()
export class AttachmentKeyRotation extends TransferWorker {
  private readonly logger = new Logger(AttachmentKeyRotation.name);
  private sweepAt = 0;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(SecretKeys) private readonly keys: SecretKeys,
    @Inject(AttachmentStorage) private readonly storage: AttachmentStorage,
    @Inject(AttachmentS3) private readonly s3: AttachmentS3,
  ) { super({busyMs: 100, idleMs: 1500, maxIdleMs: 5000, wakeOn:{db,queue:attachmentRotationWork}}); }

  async onApplicationBootstrap() {
    const status = await attachmentKeyStatus(this.db.pool, this.keys);
    if (status.missingKeys || status.unverified)
      this.logger.warn('Attachment key inventory is incomplete or keys are missing. Keep previous versions in TASKCUP_SECRET_KEYS until inventory and rotation are complete.');
    super.onApplicationBootstrap();
  }

  protected transferFailed() {
    this.logger.warn('Attachment key maintenance failed');
  }

  private async claim(versions: string[]) {
    const {rows: [job]} = await this.db.pool.query<RotationJob>(
      `WITH ${policy}, candidate AS (
         SELECT a.id,coalesce(a.blob_id,a.id) AS blob_id FROM issue_attachments a
         WHERE a.rotation_due_at<=statement_timestamp() AND ${eligible}
         ORDER BY a.rotation_due_at,a.id LIMIT 1 FOR UPDATE OF a SKIP LOCKED
       )
       UPDATE issue_attachments a SET rotation_due_at=clock_timestamp()+interval '2 minutes'
       FROM candidate CROSS JOIN policy LEFT JOIN issue_attachment_s3_objects o ON o.attachment_id=candidate.blob_id
       WHERE a.id=candidate.id
       RETURNING a.id,candidate.blob_id,a.key_id,a.thumbnail_key_id,a.thumbnail_done,policy.target,
         CASE WHEN o.state='delete' THEN CASE WHEN o.byte_count IS NOT NULL THEN 'ready' END ELSE o.state END AS state,
         a.rotation_due_at::text AS lease`,
      [this.keys.active, versions],
    );
    return job;
  }

  protected async transferBatch() {
    if (Date.now() >= this.sweepAt) {
      this.sweepAt = Date.now() + 60 * 60 * 1000;
      await this.storage.sweepRotationFiles(this.transferSignal).catch(() => this.logger.warn('Attachment rotation spool cleanup failed'));
    }
    const versions = this.keys.versions.filter(version => version !== this.keys.active);
    const {rows:[next]} = await this.db.pool.query<{waitMs:number|null}>(`
      WITH ${policy} SELECT ceil((extract(epoch FROM min(a.rotation_due_at))
        -extract(epoch FROM statement_timestamp()))*1000)::float8 AS "waitMs"
      FROM issue_attachments a WHERE ${eligible}`,[this.keys.active,versions]);
    if (next!.waitMs===null) return false;
    if (next!.waitMs>0) return {idleUntil:next!.waitMs};
    this.limitIdle(1500);
    let worked = false;
    for (let index = 0; index < batchSize && !this.transferSignal.aborted; index++) {
      const job = await this.claim(versions);
      if (!job) break;
      worked = true;
      const signal = AbortSignal.any([this.transferSignal, AbortSignal.timeout(3600000)]);
      const file = await this.maintain(job, 'key_id', signal).catch(() => false);
      const thumbnail = !job.thumbnail_done || await this.maintain(job, 'thumbnail_key_id', signal).catch(() => false);
      const retry = !this.transferSignal.aborted && !(file && thumbnail);
      await this.db.pool.query(
        `UPDATE issue_attachments SET rotation_due_at=clock_timestamp()+$3*interval '1 second'
         WHERE id=$1 AND rotation_due_at=$2::timestamptz`, [job.id, job.lease, retry ? 5 : 0],
      );
    }
    return worked;
  }

  private async maintain(job: RotationJob, slot: Slot, signal: AbortSignal) {
    const thumbnail = slot === 'thumbnail_key_id';
    const path = thumbnail ? job.id + '.thumbnail' : job.blob_id;
    const recorded = job[slot];
    const active = this.keys.active;
    if (recorded === '' || recorded === active || (recorded && job.target !== active)) return true;

    const remote = !thumbnail && job.state === 'ready';
    const actual = recorded ?? await this.inspect(path, thumbnail, remote, signal);
    if (actual !== recorded) await this.save(job, slot, actual);
    if (!actual || actual === active || job.target !== active || !this.keys.versions.includes(actual)) return true;

    if (remote) return this.s3.rotate(job.id, actual, active, signal);
    if (!thumbnail && job.state) return false; // The upload still owns the local spool.

    // A previous worker could have renamed the file just before losing its DB session.
    const current = await this.storage.keyVersion(path);
    if (current === active) return this.save(job, slot, active);
    const staged = await this.storage.prepareRotation(path, signal);
    try {
      signal.throwIfAborted();
      return await this.save(job, slot, active, () => this.storage.replace(path, staged));
    } finally {
      await rm(staged, {force: true});
    }
  }

  private async inspect(path: string, thumbnail: boolean, remote: boolean, signal: AbortSignal) {
    try {
      return await this.storage.keyVersion(path, remote ? await this.s3.open(path, signal) : undefined);
    } catch (error) {
      if (thumbnail && storageMissing(error)) return '';
      throw error;
    }
  }

  private async save(job: RotationJob, slot: Slot, key: string, publish?: () => Promise<void>) {
    return this.db.transaction(async ({client}) => {
      const {rowCount} = await client.query(
        `SELECT 1 FROM issue_attachments WHERE id=$1 AND rotation_due_at=$2::timestamptz
           AND ($3::text IS NULL OR EXISTS(SELECT 1 FROM issue_attachment_settings WHERE singleton AND rotation_target=$3))
         FOR UPDATE`, [job.id, job.lease, publish ? this.keys.active : null],
      );
      if (!rowCount) return false;
      await publish?.();
      if (slot === 'key_id')
        await client.query('UPDATE issue_attachments SET key_id=$2 WHERE id=$1 OR blob_id=$1',[job.blob_id,key]);
      else await client.query('UPDATE issue_attachments SET thumbnail_key_id=$2 WHERE id=$1',[job.id,key]);
      return true;
    });
  }
}

@Controller('admin/attachments/maintenance')
@Require('issue.attachments.manage')
export class AttachmentMaintenanceController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(SecretKeys) private readonly keys: SecretKeys,
    @Inject(AttachmentS3) private readonly s3: AttachmentS3,
  ) {}

  @Get()
  @ApiResponse(attachmentMaintenanceSchema)
  async get(@ApiQuery(emptyIssueQuery) query: unknown) {
    parse(emptyIssueQuery, query);
    const [keys, storage] = await Promise.all([attachmentKeyStatus(this.db.pool, this.keys), this.s3.queueStatus()]);
    return {keys, storage};
  }
}
