import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { link, mkdir, open, opendir, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { archiveDirectoryMode, archiveFileMode } from '../../core/archive-file-permissions';
import { SecretKeys } from '../secrets';
import { attachmentKeyVersion, fileByteSource, sealAttachment, streamAttachment, unsealAttachment, type AttachmentByteSource } from './attachment-cipher';

export { streamAttachment, type AttachmentByteSource } from './attachment-cipher';

export function storageMissing(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

@Injectable()
export class AttachmentStorage {
  private readonly directory = process.env.ATTACHMENTS_DIR ?? join(tmpdir(), 'taskcup-attachments');

  constructor(@Inject(SecretKeys) private readonly keys: SecretKeys) {}

  get activeKey() { return this.keys.active; }

  sealedPath(id: string) {
    return join(this.directory, id + '.sealed');
  }

  private async openPath(path: string) {
    const file = await open(path, 'r');
    try {
      return fileByteSource(file, (await file.stat()).size);
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  prepareBytes(id: string, bytes: Buffer) {
    return this.prepareSource(id, {
      size: bytes.length,
      read: (offset, length) => Promise.resolve(bytes.subarray(offset, offset + length)),
      close: () => Promise.resolve(),
    });
  }

  async prepare(id: string, stagedPath: string) {
    return this.prepareSource(id, await this.openPath(stagedPath));
  }

  private async prepareSource(id: string, source: AttachmentByteSource, rotation?: AbortSignal) {
    const path = join(this.directory, (rotation ? '.rotation-' : '.staged-') + randomUUID());
    try {
      await mkdir(this.directory, {recursive: true, mode: archiveDirectoryMode()});
      await pipeline(sealAttachment(source, this.keys, id), createWriteStream(path, {flags: 'wx', mode: archiveFileMode()}), {signal: rotation});
      const target = await open(path, 'r');
      try {
        await target.sync();
      } finally {
        await target.close();
      }
    } catch (error) {
      await rm(path, {force: true});
      throw error;
    } finally {
      await source.close();
    }
    return path;
  }

  async publish(id: string, path: string) {
    await link(path, this.sealedPath(id));
    await this.syncDirectory();
  }

  async replace(id: string, path: string) {
    await rename(path, this.sealedPath(id));
    await this.syncDirectory();
  }

  async keyVersion(id: string, remote?: AttachmentByteSource) {
    const source = remote ?? await this.openPath(this.sealedPath(id));
    try {
      return await attachmentKeyVersion(source);
    } finally {
      await source.close();
    }
  }

  async prepareRotation(id: string, signal: AbortSignal, remote?: () => Promise<AttachmentByteSource>) {
    return this.prepareSource(id, await this.open(id, remote), signal);
  }

  async sweepRotationFiles(signal: AbortSignal) {
    const directory = await opendir(this.directory).catch(error => {
      if (!storageMissing(error)) throw error;
    });
    if (!directory) return;
    // A rotation attempt has a one-hour deadline. Leave its spool available to
    // any live worker, including a replica from the previous deployment.
    const olderThan = Date.now() - 2 * 60 * 60 * 1000;
    for await (const entry of directory) {
      if (signal.aborted) return;
      if (!entry.isFile() || !entry.name.startsWith('.rotation-')) continue;
      const path = join(this.directory, entry.name);
      const status = await stat(path).catch(error => {
        if (!storageMissing(error)) throw error;
      });
      if (status && status.mtimeMs < olderThan) await rm(path, {force: true});
    }
  }

  private async syncDirectory() {
    const directory = await open(this.directory, 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }

  async putBytes(id: string, bytes: Buffer) {
    await this.install(id, await this.prepareBytes(id, bytes));
  }

  async putSource(id: string, source: AttachmentByteSource, replace = false) {
    await this.install(id, await this.prepareSource(id, source),replace);
  }

  private async install(id: string, path: string, replace = false) {
    try {
      if (replace) await this.replace(id,path);
      else await this.publish(id, path);
    } finally {
      await rm(path, {force: true});
    }
  }

  async stageLegacy(id: string) {
    try {
      return await this.prepare(id, join(this.directory, id));
    } catch (error) {
      if (!storageMissing(error)) throw error;
      const existing = await this.openPath(this.sealedPath(id));
      await existing.close();
      return null;
    }
  }

  async open(id: string, remote?: () => Promise<AttachmentByteSource | undefined>) {
    let source: AttachmentByteSource;
    try {
      source = await this.openPath(this.sealedPath(id));
    } catch (error) {
      if (!storageMissing(error)) throw error;
      const offsite = await remote?.();
      if (offsite) source = offsite;
      else {
        try {
          return await this.openPath(join(this.directory, id));
        } catch (legacyError) {
          if (!storageMissing(legacyError)) throw legacyError;
          // Migration can publish the envelope between the two local lookups.
          source = await this.openPath(this.sealedPath(id));
        }
      }
    }
    try {
      return await unsealAttachment(source, this.keys, id);
    } catch (error) {
      await source.close();
      throw error;
    }
  }

  // Snapshot a remote file before emitting its ZIP header. A concurrent delete
  // can then skip the whole entry, and no plaintext reaches temporary storage.
  async snapshot(source: AttachmentByteSource, signal: AbortSignal) {
    let file: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await mkdir(this.directory, {recursive: true, mode: 0o700});
      const path = join(this.directory, '.archive-' + randomUUID());
      file = await open(path, 'wx+', 0o600);
      await rm(path);
      for (let offset = 0; offset < source.size;) {
        signal.throwIfAborted();
        const bytes = await source.read(offset, Math.min(256 * 1024, source.size - offset));
        for (let written = 0; written < bytes.length;) {
          const result = await file.write(bytes, written, bytes.length - written, offset + written);
          if (!result.bytesWritten) throw Error('Could not write attachment snapshot');
          written += result.bytesWritten;
        }
        offset += bytes.length;
      }
      return fileByteSource(file, source.size);
    } catch (error) {
      await file?.close();
      throw error;
    } finally {
      await source.close();
    }
  }

  async read(id: string) {
    return streamAttachment(await this.open(id));
  }

  async removeLegacy(id: string) {
    await rm(join(this.directory, id), {force: true});
  }

  async remove(id: string) {
    await rm(this.sealedPath(id), {force: true});
    await this.removeLegacy(id);
  }
}
