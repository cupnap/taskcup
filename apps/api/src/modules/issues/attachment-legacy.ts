import { Inject, Injectable, Logger } from '@nestjs/common';
import { rm } from 'node:fs/promises';
import { Database } from '../../core';
import {TransferWorker} from '../../core/transfer-worker';
import { detectAttachmentPreview } from './attachment-preview-content';
import { AttachmentSettings } from './attachment-settings';
import { AttachmentStorage, storageMissing } from './attachment-storage';

type LegacyAttachment = {id: string; blob_id: string; name: string; content_type: string};

@Injectable()
export class AttachmentLegacyMigration extends TransferWorker {
  private after: string | null = null;
  private readonly logger = new Logger(AttachmentLegacyMigration.name);

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AttachmentStorage) private readonly storage: AttachmentStorage,
    @Inject(AttachmentSettings) private readonly settings: AttachmentSettings,
  ) { super({busyMs: 0, idleMs: 3600000}); }

  protected transferFailed() {
    this.logger.warn('Could not scan legacy attachments');
  }

  protected async transferBatch() {
    return await this.purge() === 1000;
  }

  async purge() {
    const {rows} = await this.db.pool.query<LegacyAttachment>(
      `SELECT id,coalesce(blob_id,id) AS blob_id,name,content_type FROM issue_attachments
       WHERE NOT sealed AND id > $1 ORDER BY id LIMIT 1000`,
      [this.after ?? '00000000-0000-0000-0000-000000000000'],
    );
    this.after = rows.length === 1000 ? rows.at(-1)!.id : null;
    for (const row of rows) {
      if (this.transferSignal.aborted) break;
      try {
        await this.migrate(row);
      } catch (error) {
        // Deletions may win while the plaintext file is being staged.
        if (!storageMissing(error)) this.logger.warn('Could not seal attachment ' + row.id);
      }
    }
    return rows.length;
  }

  private async contentType({blob_id, name, content_type}: LegacyAttachment) {
    if (content_type !== 'application/octet-stream') return content_type;
    const source = await this.storage.open(blob_id);
    try {
      return await detectAttachmentPreview(source, name);
    } finally {
      await source.close();
    }
  }

  private async migrate(attachment: LegacyAttachment) {
    const {id,blob_id:blobId} = attachment;
    const staged = await this.storage.stageLegacy(blobId);
    try {
      const contentType = await this.contentType(attachment);
      await this.db.transaction(async ({client}) => {
        const {rowCount} = await client.query(
          'SELECT 1 FROM issue_attachments WHERE id=$1 AND NOT sealed FOR UPDATE', [id],
        );
        if (!rowCount) return;
        if (staged && !(await this.settings.acceptsKey(client, this.storage.activeKey))) return;
        if (staged) {
          try {
            await this.storage.publish(blobId, staged);
          } catch (error) {
            if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'EEXIST') throw error;
          }
        }
        await this.storage.removeLegacy(blobId);
        await client.query('UPDATE issue_attachments SET sealed=true,content_type=$2,key_id=$3 WHERE id=$1 OR blob_id=$1',
          [blobId, contentType, await this.storage.keyVersion(blobId)]);
      });
    } finally {
      if (staged) await rm(staged, {force: true});
    }
  }
}
