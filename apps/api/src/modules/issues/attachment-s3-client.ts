import { createHash, createHmac } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { ApiError } from '../../core';
import type { OutboundClient, OutboundOptions } from '../../core/outbound';
import { outboundConfig } from '../../core/outbound-policy';
import type { AttachmentByteSource } from './attachment-storage';

export type S3Store = {id: string; endpoint: string; region: string; bucket: string; prefix: string};
export type S3Credentials = {accessKeyId: string; secretAccessKey: string};
const emptyHash = hash('');
const signingAlgorithm = 'AWS4-HMAC-SHA256';
const unavailable = () => new ApiError(503, 'ATTACHMENT_STORAGE_UNAVAILABLE', 'Attachment object storage is temporarily unavailable');

function hash(input: string) {
  return createHash('sha256').update(input).digest('hex');
}

function hmac(key: Buffer | string, data: string) {
  return createHmac('sha256', key).update(data).digest();
}

function uriSegment(segment: string) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
}

export function s3Headers(url: URL, region: string, credentials: S3Credentials, method: string,
  headers: Record<string, string>, payload: string, now = new Date()) {
  const utc = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = utc.slice(0, 8);
  const outgoing: Record<string, string> = {
    ...headers, 'x-amz-date': utc, 'x-amz-content-sha256': payload,
  };
  const canonicalHeaders: Record<string, string> = {...outgoing, host: url.host};
  const names = Object.keys(canonicalHeaders).sort();
  const fields = names.map(name => name + ':' + canonicalHeaders[name] + '\n').join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [method, url.pathname, '', fields, signedHeaders, payload].join('\n');
  const scope = day + '/' + region + '/s3/aws4_request';
  const signingText = [signingAlgorithm, utc, scope, hash(canonicalRequest)].join('\n');
  const dateKey = hmac('AWS4' + credentials.secretAccessKey, day);
  const regionKey = hmac(dateKey, region);
  const key = hmac(hmac(regionKey, 's3'), 'aws4_request');
  const signature = hmac(key, signingText).toString('hex');
  return {
    ...outgoing,
    authorization: signingAlgorithm + ' Credential=' + credentials.accessKeyId + '/' + scope +
      ',SignedHeaders=' + signedHeaders + ',Signature=' + signature,
  };
}

export class S3Object {
  private readonly url: URL;

  constructor(private readonly outbound: OutboundClient, private readonly store: S3Store, private readonly credentials: S3Credentials, id: string) {
    const prefix = store.prefix ? store.prefix.split('/') : [];
    const path = [store.bucket, ...prefix, 'attachments', id].map(uriSegment).join('/');
    this.url = new URL('/' + path, store.endpoint);
  }

  private async request(method: NonNullable<OutboundOptions['method']>, headers: Record<string, string>,
    payload: string, signal?: AbortSignal, upload?: OutboundOptions['upload']) {
    try {
      return await this.outbound.request(this.url.toString(), {
        method, signal, upload,
        headers: s3Headers(this.url, this.store.region, this.credentials, method, headers, payload),
      });
    } catch {
      throw unavailable();
    }
  }

  async put(path: string, size: number, timeoutMs: number, signal: AbortSignal) {
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(path, {signal})) digest.update(chunk as Buffer);
    const result = await this.request('PUT', {'content-type': 'application/octet-stream'}, digest.digest('hex'), signal, {
      length: size,
      timeoutMs,
      open: () => createReadStream(path, {signal}),
    });
    return result.status === 200;
  }

  async remove(signal: AbortSignal) {
    const result = await this.request('DELETE', {}, emptyHash, signal);
    if (result.status !== 204 && result.status !== 404) throw unavailable();
  }

  source(size: number, cancel?: AbortSignal): AttachmentByteSource {
    const window = Math.min(outboundConfig().maxBytes, 1024 * 1024);
    const stop = new AbortController();
    const signal = cancel ? AbortSignal.any([stop.signal, cancel]) : stop.signal;
    let cached: {start: number; bytes: Buffer} | undefined;
    return {
      size,
      read: async (offset, length) => {
        const buffers = [];
        for (let read = 0; read < length;) {
          const start = offset + read;
          if (signal.aborted || start < 0 || offset + length > size) throw unavailable();
          if (cached && cached.start <= start && start < cached.start + cached.bytes.length) {
            const bytes = cached.bytes.subarray(start - cached.start, offset + length - cached.start);
            buffers.push(bytes);
            read += bytes.length;
            continue;
          }
          // Read ahead for sequential decryption. ZIP directory lookups
          // usually need only a small range near the end of the object.
          const count = Math.min(window, length >= 128 * 1024 ? size - start : length - read);
          const last = start + count - 1;
          const range = 'bytes=' + start + '-' + last;
          const result = await this.request('GET', {range}, emptyHash, signal);
          if (result.status !== 206 || result.body.length !== count ||
              result.headers['content-range'] !== 'bytes ' + start + '-' + last + '/' + size) throw unavailable();
          cached = {start, bytes: result.body};
        }
        return Buffer.concat(buffers, length);
      },
      close: async () => stop.abort(),
    };
  }
}
