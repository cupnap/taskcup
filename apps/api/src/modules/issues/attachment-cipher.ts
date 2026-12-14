import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { SecretKeys } from '../secrets';

const magic = Buffer.from('TRKATT01');
const chunkSize = 256 * 1024;
const tagSize = 16;
const headerSize = 96;
const context = Buffer.from('taskcup.attachment.v1');

export interface AttachmentByteSource {
  size: number;
  read(offset: number, length: number): Promise<Buffer>;
  close(): Promise<void>;
}

export function fileByteSource(file: FileHandle, size: number): AttachmentByteSource {
  return {
    size,
    async read(offset, length) {
      const bytes = Buffer.alloc(length);
      for (let position = 0; position < length;) {
        const {bytesRead} = await file.read(bytes, position, length - position, offset + position);
        if (bytesRead === 0) throw Error('Unexpected end of attachment');
        position += bytesRead;
      }
      return bytes;
    },
    close: () => file.close(),
  };
}

function chunkCount(size: number) {
  // Even the header of an empty attachment is authenticated.
  return Math.max(1, Math.ceil(size / chunkSize));
}

function chunkLength(size: number, index: number) {
  return Math.min(chunkSize, size - index * chunkSize);
}

function keyVersion(header: Buffer) {
  const version = header.toString('ascii', 8, 72).replace(/\0+$/, '');
  if (!header.subarray(0, 8).equals(magic) || !/^[a-zA-Z0-9_-]{1,64}$/.test(version))
    throw Error('Invalid attachment envelope');
  return version;
}

export async function attachmentKeyVersion(source: AttachmentByteSource) {
  return keyVersion(await source.read(0, headerSize));
}

function envelope(header: Buffer, keys: SecretKeys, id: string) {
  const version = keyVersion(header);
  const salt = header.subarray(72, 88);
  const size = Number(header.readBigUInt64BE(88));
  if (!Number.isSafeInteger(size) || size > 2147483647)
    throw Error('Invalid attachment envelope');
  const key = Buffer.from(hkdfSync('sha256', keys.get(version), salt, context, 32));
  const aad = Buffer.concat([context, Buffer.from(id, 'utf8'), header]);
  return {
    size,
    seal(index: number, bytes: Buffer) {
      const cipher = createCipheriv('aes-256-gcm', key, nonce(index), {authTagLength: tagSize});
      cipher.setAAD(aad);
      return Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
    },
    open(index: number, chunk: Buffer) {
      const cipher = createDecipheriv('aes-256-gcm', key, nonce(index), {authTagLength: tagSize});
      cipher.setAAD(aad);
      cipher.setAuthTag(chunk.subarray(-tagSize));
      return Buffer.concat([cipher.update(chunk.subarray(0, -tagSize)), cipher.final()]);
    },
  };
}

function nonce(index: number) {
  const bytes = Buffer.alloc(12);
  bytes.writeUInt32BE(index, 8);
  return bytes;
}

export function sealAttachment(source: AttachmentByteSource, keys: SecretKeys, id: string) {
  const header = Buffer.alloc(headerSize);
  magic.copy(header);
  header.write(keys.active, 8, 64, 'ascii');
  randomBytes(16).copy(header, 72);
  header.writeBigUInt64BE(BigInt(source.size), 88);
  const cipher = envelope(header, keys, id);
  return Readable.from((async function* () {
    yield header;
    for (let index = 0; index < chunkCount(source.size); index++) {
      const chunk = await source.read(index * chunkSize, chunkLength(source.size, index));
      yield cipher.seal(index, chunk);
    }
  })());
}

export async function unsealAttachment(source: AttachmentByteSource, keys: SecretKeys, id: string) {
  const header = await source.read(0, headerSize);
  const cipher = envelope(header, keys, id);
  const {size} = cipher;
  if (source.size !== headerSize + size + tagSize * chunkCount(size))
    throw Error('Unexpected attachment envelope size');
  return {
    size,
    async read(offset: number, length: number) {
      const chunks: Buffer[] = [];
      const first = Math.floor(offset / chunkSize);
      const last = length === 0 ? first : Math.floor((offset + length - 1) / chunkSize);
      for (let index = first; index <= last; index++) {
        const position = index * chunkSize;
        const chunk = await source.read(headerSize + index * (chunkSize + tagSize), chunkLength(size, index) + tagSize);
        chunks.push(cipher.open(index, chunk).subarray(Math.max(0, offset - position), offset + length - position));
      }
      return Buffer.concat(chunks, length);
    },
    close: () => source.close(),
  } satisfies AttachmentByteSource;
}

export function streamAttachment(file: AttachmentByteSource, start = 0, end = file.size) {
  const stream = Readable.from((async function* () {
    if (start === end) await file.read(start, 0);
    for (let offset = start; offset < end;) {
      const length = Math.min(chunkSize - offset % chunkSize, end - offset);
      yield await file.read(offset, length);
      offset += length;
    }
  })());
  stream.once('close', () => void file.close().catch(() => undefined));
  return stream;
}
