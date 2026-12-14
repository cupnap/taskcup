import { Controller, Get, Header, Inject, Injectable, Param, Req, Res } from '@nestjs/common';
import {
  attachmentArchiveDetailSchema, attachmentArchiveSchema, idSchema, type Actor, type AttachmentArchive,
} from '@taskcup/shared';
import type { Response } from 'express';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { RandomAccessReader, fromRandomAccessReader, getFileNameLowLevel, type Entry, type ZipFile } from 'yauzl';
import { ZipFile as ArchiveWriter } from 'yazl';
import { ApiError, parse, Require, UnscopedParams, type ActorRequest } from '../../core';
import { chargeRead, ManualReadQuota } from '../../core/api-admission';
import { ApiMediaType, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { safeArchiveSegment } from './attachment-names';
import { AttachmentSettings } from './attachment-settings';
import { streamAttachment, type AttachmentByteSource } from './attachment-storage';
import { IssueAttachments, attachmentDisposition, attachmentRequestSignal, attachmentStream } from './attachments';
import { IssueScopeErrors, emptyIssueQuery } from './scope';

declare module 'yauzl' {
  export function getFileNameLowLevel(flags: number, name: Buffer, extra: Entry['extraFields'], strict: boolean): string;
}

function inspectEntry(entry: Entry) {
  // When decoding is disabled, yauzl returns the raw name bytes.
  const raw = entry.fileName as unknown as Buffer;
  const original = getFileNameLowLevel(entry.generalPurposeBitFlag, raw, entry.extraFields, true);
  const path = original.replaceAll('\\', '/');
  const directory = path.endsWith('/');
  const parts = path.split('/').filter(Boolean);
  const name = (parts.length ? parts.map(safeArchiveSegment).join('/') : '_') + (directory ? '/' : '');
  const unixType = (entry.externalFileAttributes >>> 16) & 0o170000;
  const unsafe = name !== original || original.includes('\ufffd') ||
    ((entry.versionMadeBy >>> 8) === 3 && unixType !== 0 && unixType !== 0o100000 && unixType !== 0o040000);
  return {name, directory, unsafe, size: entry.uncompressedSize, compressedSize: entry.compressedSize};
}

const skippedEntry = 'ПРОПУЩЕНО.txt';
const entryLimit = 1000;
const readWindow = 64 * 1024;
const invalidZip = () => new ApiError(400, 'INVALID_ARCHIVE', 'Attachment is not a readable ZIP archive');

/** ZIP expansion only reads the end record and central directory. */
class ArchiveReader extends RandomAccessReader {
  private window: Buffer = Buffer.alloc(0);
  private offset = 0;

  constructor(private readonly file: AttachmentByteSource) { super(); }

  _readStreamForRange(start: number, end: number) {
    return Readable.from(this.range(start, end));
  }

  private async *range(start: number, end: number) {
    if (start < 0 || end < start || end > this.file.size || end - start > readWindow * 3) throw invalidZip();
    if (start < this.offset || end > this.offset + this.window.length) {
      const length = Math.min(this.file.size - start, Math.max(readWindow, end - start));
      this.window = await this.file.read(start, length);
      this.offset = start;
    }
    yield this.window.subarray(start - this.offset, end - this.offset);
  }
}

async function archiveEntries(file: AttachmentByteSource): Promise<AttachmentArchive> {
  let archive: ZipFile | undefined;
  try {
    archive = await new Promise<ZipFile>((resolve, reject) => fromRandomAccessReader(
      new ArchiveReader(file), file.size, {autoClose: false, lazyEntries: true, decodeStrings: false},
      (error, result) => error ? reject(error) : resolve(result),
    ));
    const entries: AttachmentArchive['entries'] = [];
    for (let index = 0; index < Math.min(entryLimit, archive.entryCount); index++) {
      const waiting = once(archive, 'entry');
      archive.readEntry();
      const [entry] = await waiting as [Entry];
      entries.push(inspectEntry(entry));
    }
    return {entries, totalEntryCount: archive.entryCount};
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw invalidZip();
  } finally {
    archive?.close();
    await file.close();
  }
}

function zipName(input: string, names: Map<string, number>) {
  const name = safeArchiveSegment(input);
  const lastDot = name.lastIndexOf('.');
  const extension = lastDot > 0 && name.length - lastDot < 16 ? name.slice(lastDot) : '';
  let stem = extension ? name.slice(0, lastDot) : name;
  while (Buffer.byteLength(stem + extension) > 230) stem = Array.from(stem).slice(0, -1).join('');
  const base = (stem + extension).toLowerCase();
  for (let occurrence = names.get(base) ?? 1; ; occurrence++) {
    const entry = stem + (occurrence === 1 ? '' : ' (' + occurrence + ')') + extension;
    const key = entry.toLowerCase();
    if (names.has(key)) continue;
    names.set(key, 2);
    names.set(base, occurrence + 1);
    return entry;
  }
}

@Injectable()
class AttachmentArchives {
  constructor(
    @Inject(IssueAttachments) private readonly attachments: IssueAttachments,
    @Inject(AttachmentSettings) private readonly settings: AttachmentSettings,
  ) {}

  private async requireZip() {
    if (!(await this.settings.get()).zipEnabled)
      throw new ApiError(403, 'ATTACHMENT_ZIP_DISABLED', 'ZIP support is disabled');
  }

  async expand(actor: Actor, key: string, id: string, human: boolean) {
    const attachment = await this.attachments.metadata(actor, key, id);
    await this.requireZip();
    const metadata = attachment.contentType === 'application/zip'
      ? await archiveEntries(await this.attachments.openFile(attachment.id))
      : {entries: [], totalEntryCount: 0};
    return human ? {...metadata, attachment} : metadata;
  }

  private async openCurrent(id: string, signal: AbortSignal) {
    const file = await this.attachments.openFile(id, signal, true).catch(async error => {
      if (await this.attachments.exists(id)) throw error;
    });
    if (!file) return;
    let current = false;
    try {
      current = await this.attachments.exists(id);
      if (current) return file;
    } finally {
      if (!current) await file.close();
    }
  }

  async download(req: ActorRequest, key: string, res: Response) {
    // Check visibility before revealing the instance ZIP setting or writing response headers.
    const items = await chargeRead(req,async ()=>{
      const items=await this.attachments.archiveItems(req.actor,key);
      await this.requireZip();
      return items;
    },{rows:value=>value.length});
    const signal = attachmentRequestSignal(res);
    const archive = new ArchiveWriter();
    // yazl's output is a PassThrough.
    const output = archive.outputStream as Readable;
    const names = new Map([[skippedEntry.toLowerCase(), 2]]);
    const skipped: string[] = [];
    let active: Readable | undefined;
    output.once('close', () => active?.destroy());
    archive.on('error', () => output.destroy(new Error('Attachment archive interrupted')));
    const stream = attachmentStream(output, {
      type: 'application/zip', disposition: attachmentDisposition({name: key + '.zip', preview: false}),
    }, res);

    const populate = async () => {
      for (const attachment of items) {
        if (output.destroyed) return;
        const name = zipName(attachment.name, names);
        const file = await this.openCurrent(attachment.id, signal);
        if (!file) {
          skipped.push(name);
          continue;
        }
        if (output.destroyed) {
          await file.close();
          return;
        }
        active = streamAttachment(file);
        archive.addReadStream(active, name, {compress: false, size: attachment.size, mtime: new Date(attachment.createdAt)});
        await finished(active, {signal, cleanup: true});
        active = undefined;
      }
      if (!output.destroyed) {
        if (skipped.length) archive.addBuffer(Buffer.from(skipped.join('\n') + '\n'), skippedEntry);
        archive.end();
      }
    };
    void populate().catch(() => output.destroy(new Error('Attachment archive interrupted')));
    return stream;
  }
}

@Controller('issues/:issueKey/attachments')
@IssueScopeErrors()
export class AttachmentArchivesController {
  constructor(@Inject(AttachmentArchives) private readonly archives: AttachmentArchives) {}

  @Get('download-all')
  @Require('issue.view', 'issueKey')
  @ApiMediaType('application/zip')
  @ManualReadQuota()
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Cache-Control', 'private, no-store')
  @Header('Content-Security-Policy', "default-src 'none'; sandbox")
  download(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiQuery(emptyIssueQuery) query: unknown,
    @Res({passthrough: true}) res: Response) {
    parse(emptyIssueQuery, query);
    return this.archives.download(req, key, res);
  }

  @Get(':attachmentId/expand/raw')
  @Require('issue.view', 'issueKey')
  @UnscopedParams('attachmentId')
  @ApiResponse(attachmentArchiveSchema)
  @Header('Cache-Control', 'private, no-store')
  raw(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiParam('attachmentId', idSchema) id: string,
    @ApiQuery(emptyIssueQuery) query: unknown) {
    parse(emptyIssueQuery, query);
    return this.archives.expand(req.actor, key, id, false);
  }

  @Get(':attachmentId/expand/human')
  @Require('issue.view', 'issueKey')
  @UnscopedParams('attachmentId')
  @ApiResponse(attachmentArchiveDetailSchema)
  @Header('Cache-Control', 'private, no-store')
  human(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiParam('attachmentId', idSchema) id: string,
    @ApiQuery(emptyIssueQuery) query: unknown) {
    parse(emptyIssueQuery, query);
    return this.archives.expand(req.actor, key, id, true);
  }
}
export { AttachmentArchives };
