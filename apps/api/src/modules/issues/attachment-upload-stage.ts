import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, mkdtempSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {ApiError} from '../../core';
import type { AttachmentByteSource } from './attachment-cipher';

type UploadCipher = {key: Buffer; nonce: Buffer; tag: Buffer};
export type StagedUpload = {path: string; size: number; originalname: string; encryption: UploadCipher};
type MultipartFile = {stream: Readable; path?: string};

let directory: string | undefined;
function uploadDirectory() {
  if (directory) return directory;
  const path = mkdtempSync(join(tmpdir(), 'taskcup-uploads-'));
  process.once('exit', () => rmSync(path, {recursive: true, force: true}));
  directory = path;
  return path;
}

async function stage(file: MultipartFile,charge?: (bytes:number)=>void) {
  const path = join(uploadDirectory(), randomUUID());
  // Multer can unlink the pending file if the client disconnects mid-transfer.
  file.path = path;
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const output = createWriteStream(path, {flags: 'wx', mode: 0o600});
  const meter=charge && new Transform({
    transform(chunk:Buffer,_encoding,done) {
      try {charge(chunk.length);}
      catch (error) {done(error instanceof Error?error:Error('Attachment budget exceeded'));return;}
      done(null,chunk);
    },
  });
  try {
    if (meter) await pipeline(file.stream,meter,cipher,output);
    else await pipeline(file.stream,cipher,output);
    return {path, size: output.bytesWritten, encryption: {key, nonce, tag: cipher.getAuthTag()}};
  } catch (error) {
    await rm(path, {force: true});
    throw error;
  }
}

export const encryptedUploadStaging = {
  _handleFile(_request: unknown, file: MultipartFile,
    finish: (error: unknown, staged?: Omit<StagedUpload, 'originalname'>) => void) {
    void stage(file).then(staged => finish(null, staged), error => finish(error));
  },
  _removeFile(_request: unknown, file: {path?: string}, finish: (error?: unknown) => void) {
    if (!file.path) { finish(); return; }
    void rm(file.path, {force: true}).then(() => finish(), error => finish(error));
  },
};

export function boundedEncryptedUploadStaging(maxBytes:number) {
  let bytes=0;
  return {
    ...encryptedUploadStaging,
    _handleFile(_request:unknown,file:MultipartFile,finish:(error:unknown,staged?:Omit<StagedUpload,'originalname'>)=>void) {
      void stage(file,chunk=>{
        bytes+=chunk;
        if (bytes>maxBytes) throw new ApiError(413,'PAYLOAD_TOO_LARGE','Attachments exceed the submission size limit');
      }).then(staged=>finish(null,staged),error=>finish(error));
    },
  };
}

export function openStagedUpload(upload: StagedUpload): AttachmentByteSource {
  const {key, nonce, tag} = upload.encryption;
  const decoder = createDecipheriv('aes-256-gcm', key, nonce, {authTagLength: 16});
  decoder.setAuthTag(tag);
  const completed = pipeline(createReadStream(upload.path), decoder);
  // Decoder errors propagate to its iterator. Also settle the pipeline if the
  // caller cancels before it reads the first block.
  void completed.catch(() => undefined);
  const blocks = decoder[Symbol.asyncIterator]();
  let pending: Buffer = Buffer.alloc(0);
  let position = 0;
  return {
    size: upload.size,
    async read(offset, length) {
      if (offset !== position) throw Error('Upload spool requires sequential reads');
      const bytes = Buffer.alloc(length);
      for (let written = 0; written < length;) {
        if (!pending.length) {
          const chunk = await blocks.next();
          if (chunk.done) throw Error('Incomplete attachment spool');
          pending = chunk.value as Buffer;
        }
        const copied = pending.copy(bytes, written);
        pending = pending.subarray(copied);
        written += copied;
      }
      position += length;
      if (position === upload.size) {
        // Finish GCM verification before the destination can be published.
        if (pending.length || !(await blocks.next()).done) throw Error('Invalid attachment spool size');
        await completed;
      }
      return bytes;
    },
    async close() {
      decoder.destroy();
      await completed.catch(() => undefined);
    },
  };
}
