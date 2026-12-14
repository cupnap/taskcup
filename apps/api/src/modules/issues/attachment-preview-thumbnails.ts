import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
// eslint-disable-next-line taskcup/outbound-client -- Starts only the bundled raster decoder without a shell.
import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Database, EventBus } from '../../core';
import {TransferWorker} from '../../core/transfer-worker';
import { rasterPreviewType } from './attachment-preview-content';
import { AttachmentSettings, attachmentThumbnailWork } from './attachment-settings';
import { AttachmentStorage } from './attachment-storage';
import { IssueAttachments } from './attachments';

type Job = {id: string; size: number; contentType: string; lease: string};
const maxDecoderFailures = 3;
const chunkSize = 256 * 1024;
const decodeFailed = () => Error('Attachment thumbnail decoder failed');

function decodeThumbnail(input: Buffer, signal: AbortSignal) {
  const extension = extname(__filename);
  const entry = join(__dirname, 'attachment-preview-decoder' + extension);
  const args = extension === '.ts' ? ['--import', 'tsx', entry] : [entry];
  return new Promise<Buffer>((resolve, reject) => {
    const worker = spawn(process.execPath, args, {
      signal, timeout: 4000, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'],
      env: {UV_THREADPOOL_SIZE: '1', VIPS_BLOCK_UNTRUSTED: '1', LANG: 'C.UTF-8'},
    });
    const chunks: Buffer[] = [];
    let length = 0;
    worker.once('error', () => reject(decodeFailed()));
    worker.stdout.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > 1024 * 1024) {
        worker.kill('SIGKILL');
        reject(decodeFailed());
        return;
      }
      chunks.push(chunk);
    });
    worker.once('close', (status) => {
      if (status === 0 && length) resolve(Buffer.concat(chunks, length));
      else reject(decodeFailed());
    });
    worker.stdin.on('error', () => { /* The exit status reports decoder failures. */ });
    worker.stdin.end(input);
  });
}

@Injectable()
export class AttachmentThumbnails extends TransferWorker implements OnModuleInit {
  private readonly logger = new Logger(AttachmentThumbnails.name);
  private unsubscribe?: () => void;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(EventBus) private readonly events: EventBus,
    @Inject(IssueAttachments) private readonly attachments: IssueAttachments,
    @Inject(AttachmentSettings) private readonly settings: AttachmentSettings,
    @Inject(AttachmentStorage) private readonly storage: AttachmentStorage,
  ) { super({busyMs: 50, idleMs: 1500, maxIdleMs: 5000, wakeOn: {db, queue: attachmentThumbnailWork}}); }

  onModuleInit() {
    this.unsubscribe = this.events.subscribe(
      (event, signal) => {
        if (event.type === 'issue.attachment.added') return this.run(signal, event.payload.attachmentId);
      },
      {mode: 'durable', name: attachmentThumbnailWork, types: ['issue.attachment.added']},
    );
  }

  async onModuleDestroy() {
    this.unsubscribe?.();
    await super.onModuleDestroy();
  }

  protected transferBatch() {
    // Include historic attachments and uploads made while previews were disabled.
    return this.run(this.transferSignal);
  }

  protected transferFailed() {
    this.logger.warn('Attachment thumbnail backfill failed');
  }

  private async claim(id: string | undefined) {
    const selector = id ? ' AND a.id=$1::uuid' : '';
    const {rows: [job]} = await this.db.pool.query<Job>(
      `WITH pending AS (
         SELECT a.id FROM issue_attachments a JOIN issues i ON i.id=a.issue_id AND i.deleted_at IS NULL
         WHERE NOT a.thumbnail_done AND a.preview AND a.size<=20971520 AND a.thumbnail_attempt_at<=statement_timestamp()
           AND EXISTS(SELECT 1 FROM issue_attachment_settings WHERE singleton AND thumbnails)${selector}
         ORDER BY a.thumbnail_attempt_at,a.id LIMIT 1 FOR UPDATE OF a SKIP LOCKED
       )
       UPDATE issue_attachments a SET thumbnail_attempt_at=clock_timestamp()+interval '30 seconds'
       FROM pending WHERE a.id=pending.id
       RETURNING a.id,a.size,a.content_type AS "contentType",a.thumbnail_attempt_at::text AS lease`,
      id ? [id] : [],
    );
    return job;
  }

  private async run(signal: AbortSignal, id?: string) {
    signal = AbortSignal.any([signal, this.transferSignal, AbortSignal.timeout(9000)]);
    signal.throwIfAborted();
    const job = await this.claim(id);
    if (!job) return false;
    try {
      signal.throwIfAborted();
      const bytes = rasterPreviewType(job.contentType) ? await this.read(job, signal) : null;
      let thumbnail: Buffer | null = null;
      if (bytes) {
        try {
          thumbnail = await decodeThumbnail(bytes, signal);
        } catch (error) {
          signal.throwIfAborted();
          if (await this.decoderFailed(job)) return true;
          throw error;
        }
      }
      signal.throwIfAborted();
      await this.complete(job, thumbnail);
    } catch {
      // Keep the lease when a source is temporarily unavailable or the replica
      // shuts down. The indexed backfill resumes the job after expiration.
      throw Error('Attachment thumbnail could not be completed');
    }
    return true;
  }

  private async decoderFailed(job: Job) {
    const {rows: [row]} = await this.db.pool.query<{thumbnail_done: boolean}>(
      `UPDATE issue_attachments SET thumbnail_failures=thumbnail_failures+1,
         thumbnail_done=thumbnail_failures+1 >= $3,
         thumbnail_key_id=CASE WHEN thumbnail_failures+1 >= $3 THEN '' ELSE NULL END
       WHERE id=$1 AND NOT thumbnail_done AND thumbnail_attempt_at=$2::timestamptz RETURNING thumbnail_done`,
      [job.id, job.lease, maxDecoderFailures],
    );
    return row?.thumbnail_done;
  }

  private async read(job: Job, signal: AbortSignal) {
    const file = await this.attachments.openFile(job.id, signal);
    try {
      if (job.size !== file.size) throw Error('Attachment size mismatch');
      const bytes = Buffer.alloc(file.size);
      for (let offset = 0; offset < file.size; offset += chunkSize) {
        signal.throwIfAborted();
        const chunk = await file.read(offset, Math.min(chunkSize, file.size - offset));
        chunk.copy(bytes, offset);
      }
      return bytes;
    } finally {
      await file.close();
    }
  }

  private async complete(job: Job, thumbnail: Buffer | null) {
    const key = job.id + '.thumbnail';
    const staged = thumbnail ? await this.storage.prepareBytes(key, thumbnail) : null;
    try {
      await this.db.transaction(async ({client}) => {
        const {rowCount} = await client.query(
          `SELECT 1 FROM issue_attachments a JOIN issues i ON i.id=a.issue_id AND i.deleted_at IS NULL
           WHERE a.id=$1 AND NOT a.thumbnail_done AND a.thumbnail_attempt_at=$2::timestamptz FOR UPDATE OF a`,
          [job.id, job.lease],
        );
        if (!rowCount) return;
        if (!(await this.settings.get(client, true)).thumbnails) {
          await client.query("UPDATE issue_attachments SET thumbnail_attempt_at='-infinity' WHERE id=$1", [job.id]);
          return;
        }
        if (staged) {
          if (!(await this.settings.acceptsKey(client, this.storage.activeKey))) return;
          try {
            await this.storage.publish(key, staged);
          } catch (error) {
            // A previous process may have published before its transaction committed.
            if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
          }
        }
        await client.query('UPDATE issue_attachments SET thumbnail_done=true,thumbnail_key_id=$2 WHERE id=$1',
          [job.id, thumbnail ? await this.storage.keyVersion(key) : '']);
      });
    } finally {
      if (staged) await rm(staged, {force: true});
    }
  }
}
