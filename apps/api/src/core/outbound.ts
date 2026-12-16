import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import {createConnection,isIP,type Socket} from 'node:net';
import {checkServerIdentity,connect as connectTls} from 'node:tls';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { destinationHost, isInternalAddress, outboundAllowlist, outboundConfig, outboundUrl, pinnedAddress, requireOutgoingDomain, type OutboundPolicyStore, type DestinationResolver } from './outbound-policy';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { ApiError } from './errors';
import {resolveOutboundSocket} from './outbound-socket';

export interface OutboundOptions {
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Readonly<Record<string, string>>;
  body?: string | Buffer;
  // Open a fixed-length PUT body only after the destination has passed policy.
  upload?: {length: number; open: () => Readable; timeoutMs?: number};
  maxRedirects?: number;
  onRedirect?: (redirect: {fromOrigin: string; to: string; remaining: number}) => void;
  signal?: AbortSignal;
  captureBytes?: number;
  maxResponseBytes?: number;
}

export interface OutboundResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

const invalid = () => new ApiError(400,'OUTBOUND_INPUT','Invalid outbound HTTP request');
const redirectError = () => new ApiError(400,'OUTBOUND_REDIRECT','Outbound redirect is prohibited or exceeds the limit');
const timeout = () => new ApiError(504,'OUTBOUND_TIMEOUT','Outbound request timed out');
const upstreamError = () => new ApiError(502,'OUTBOUND_FAILED','Could not complete outbound request');
const sizeError = () => new ApiError(502,'OUTBOUND_SIZE','Outbound response exceeds the size limit');
const redirectStatuses = new Set([301,302,303,307,308]);
const forbiddenHeader = /^(?:host|connection|proxy-.*|transfer-encoding|content-length|upgrade|te|trailer|expect|keep-alive)$/i;

function requestHeaders(input?:Readonly<Record<string,string>>) {
  const headers: Record<string,string> = Object.create(null);
  for (const [name,value] of Object.entries(input ?? {})) {
    if (forbiddenHeader.test(name) || typeof value !== 'string') throw invalid();
    try {
      http.validateHeaderName(name);
      http.validateHeaderValue(name,value);
    } catch { throw invalid(); }
    headers[name.toLowerCase()] = value;
  }
  return headers;
}

function exactUploadLength(length: number) {
  let remaining = length;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      remaining -= chunk.length;
      if (remaining < 0) return callback(invalid());
      callback(null, chunk);
    },
    flush(callback) {
      callback(remaining === 0 ? undefined : invalid());
    },
  });
}

type TransferResponse=OutboundResponse & {stream?:Readable};

function responseStream(response:IncomingMessage,maxBytes:number) {
  let received=0;
  const bounded=new Transform({
    transform(chunk:Buffer,_encoding,callback) {
      received+=chunk.length;
      callback(received>maxBytes?sizeError():null,chunk);
    },
  });
  // Backpressure and cancellation propagate to the socket, including when a consumer abandons a download.
  void pipeline(response,bounded).catch(()=>{});
  return bounded;
}

function send(url: URL, address:string, method:string, headers:Record<string,string>, body:string|Buffer|undefined,
  config: ReturnType<typeof outboundConfig>, signal: AbortSignal, captureBytes?: number, upload?: OutboundOptions['upload'], stream=false) {
  const tls = url.protocol === 'https:';
  const host = destinationHost(url);
  // The transport receives an IP literal. Host, TLS SNI and certificate verification use the URL authority.
  return new Promise<TransferResponse>((resolve,reject) => {
    let writing: Promise<void> | undefined;
    const request = (tls ? https : http).request({
      hostname:address, port:url.port || (tls ? 443 : 80), path:url.pathname + url.search, method, signal,
      headers:{...headers, host:url.host, ...(upload ? {'content-length': String(upload.length)} : {})},
      agent:false, servername:tls && !isIP(host) ? host : undefined,
      rejectUnauthorized:true,
    }, response => {
      if (stream) {
        const status=response.statusCode!;
        const result={status,headers:response.headers,body:Buffer.alloc(0)};
        if (status<200 || status>=300) {
          resolve(result);
          response.destroy();
        } else if (Number(response.headers['content-length'])>config.maxBytes) {
          reject(sizeError());
          response.destroy();
        } else resolve({...result,stream:responseStream(response,config.maxBytes)});
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      function tooLarge() {
        reject(sizeError());
        request.destroy();
        response.destroy();
      }
      response.on('error', () => reject(upstreamError()));
      response.on('aborted', () => reject(upstreamError()));
      const finish = () => {
        const result = {status:response.statusCode!,headers:response.headers,body:Buffer.concat(chunks,bytes)};
        if (writing && result.status >= 200 && result.status < 300) {
          void writing.then(() => resolve(result), () => reject(upstreamError()));
        } else {
          resolve(result);
          if (writing) request.destroy();
        }
      };
      if (captureBytes === undefined && Number(response.headers['content-length']) > config.maxBytes && method !== 'HEAD') return tooLarge();
      response.on('data', (chunk: Buffer) => {
        const kept = captureBytes === undefined ? chunk : chunk.subarray(0, captureBytes - bytes);
        bytes += kept.length;
        if (bytes > config.maxBytes) return tooLarge();
        chunks.push(kept);
        if (bytes === captureBytes) {
          finish();
          response.destroy();
          request.destroy();
        }
      });
      response.on('end', finish);
    });
    const dialTimer = setTimeout(() => request.destroy(
      new ApiError(504,'OUTBOUND_CONNECT_TIMEOUT','Outbound connection timed out'),
    ),config.connectMs);
    request.once('socket', socket => {
      socket.once(tls ? 'secureConnect' : 'connect', () => clearTimeout(dialTimer));
    });
    request.once('close', () => clearTimeout(dialTimer));
    request.once('error', error => reject(error instanceof ApiError ? error : upstreamError()));
    if (!upload) {
      request.end(body);
      return;
    }
    try {
      writing = pipeline(upload.open(), exactUploadLength(upload.length), request, {signal});
      void writing.catch(() => reject(upstreamError()));
    } catch {
      request.destroy();
      reject(upstreamError());
    }
  });
}

// A caller whose destinations come from untrusted input decides every hop itself: which internal hosts and
// networks it may reach (replacing OUTBOUND_ALLOWLIST), and it sees each pinned hop before the request is sent.
export type OutboundDestinations = {
  allow(url: URL): Promise<readonly string[]>;
  connecting?(url: URL, address: string, internalAddress: boolean): Promise<void> | void;
};

export class OutboundClient {
  constructor(private readonly resolve: DestinationResolver = hostname => lookup(hostname,{all:true,verbatim:true}),
    private readonly policy?:OutboundPolicyStore, private readonly destinations?: OutboundDestinations,
    private readonly publicOnly = false) {}

  private async config() {
    return outboundConfig(this.publicOnly);
  }

  private async address(url:URL,config:ReturnType<typeof outboundConfig>) {
    if (this.policy) await requireOutgoingDomain(this.policy,url);
    if (!this.destinations) return pinnedAddress(url,config,this.resolve);
    const address = await pinnedAddress(url,{...config,...outboundAllowlist(await this.destinations.allow(url))},this.resolve);
    await this.destinations.connecting?.(url,address,isInternalAddress(address));
    return address;
  }

  async check(input: string) {
    const url = outboundUrl(input);
    const config = await this.config();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.address(url,config),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timeout()), config.timeoutMs); }),
      ]);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(400, 'OUTBOUND_ADDRESS', 'Outbound destination could not be resolved');
    } finally {
      clearTimeout(timer);
    }
    return url.toString();
  }

  request(input:string, options:OutboundOptions = {}): Promise<OutboundResponse> {
    return this.transfer(input,options,false);
  }

  download(input:string,options:Pick<OutboundOptions,'headers'|'maxRedirects'|'signal'> & {maxResponseBytes:number}) {
    return this.transfer(input,options,true);
  }

  private async transfer(input:string, options:OutboundOptions,stream:boolean): Promise<TransferResponse> {
    let url = outboundUrl(input);
    const maxRedirects = options.maxRedirects ?? 0;
    let method = options.method ?? 'GET';
    let body = options.body;
    const upload = options.upload;
    let headers = requestHeaders(options.headers);
    if (!Number.isInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 5 ||
        !['GET','HEAD','POST','PUT','PATCH','DELETE'].includes(method) ||
        (body !== undefined && (['GET','HEAD'].includes(method) || !(typeof body === 'string' || Buffer.isBuffer(body))))) throw invalid();
    if (upload && (method !== 'PUT' || body !== undefined || maxRedirects || options.captureBytes !== undefined ||
        typeof upload.open !== 'function' ||
        !Number.isSafeInteger(upload.length) || upload.length < 0 ||
        (upload.timeoutMs !== undefined && (!Number.isInteger(upload.timeoutMs) || upload.timeoutMs < 1 || upload.timeoutMs > 3600000))))
      throw invalid();
    const config = await this.config();
    if (options.maxResponseBytes !== undefined) {
      if (!Number.isSafeInteger(options.maxResponseBytes) || options.maxResponseBytes < 1 ||
          options.maxResponseBytes > 2_147_483_647 || options.captureBytes !== undefined) throw invalid();
      config.maxBytes = options.maxResponseBytes;
    }
    if (options.captureBytes !== undefined && (!Number.isInteger(options.captureBytes) ||
      options.captureBytes < 1)) throw invalid();
    const captureBytes = options.captureBytes === undefined ? undefined : Math.min(options.captureBytes, config.maxBytes);
    const abort = new AbortController();
    const signals=[abort.signal];
    if (options.signal) signals.push(options.signal);
    // Keep the deadline active while the caller consumes the returned stream.
    if (stream) signals.push(AbortSignal.timeout(config.timeoutMs));
    const signal=AbortSignal.any(signals);
    if (signal.aborted) throw timeout();
    const deadline = new Promise<never>((_,reject) => signal.addEventListener('abort',()=>reject(timeout()),{once:true}));
    const timer = setTimeout(() => abort.abort(),upload?.timeoutMs ?? config.timeoutMs);
    try {
      for (let hop = 0; ; hop++) {
        const address = await Promise.race([this.address(url,config),deadline]);
        const result = await Promise.race([send(url,address,method,headers,body,config,signal,captureBytes,upload,stream),deadline]);
        const location = result.headers.location;
        if (!location || !redirectStatuses.has(result.status) || !maxRedirects) return result;
        if (hop >= maxRedirects) throw redirectError();
        const next = outboundUrl(location,url);
        if (url.protocol === 'https:' && next.protocol !== 'https:') throw redirectError();
        if ((result.status === 303 && method !== 'HEAD') || ([301,302].includes(result.status) && method === 'POST')) {
          method = 'GET';
          body = undefined;
          delete headers['content-type'];
        }
        if (next.origin !== url.origin) {
          if (method !== 'GET' && method !== 'HEAD') throw redirectError();
          headers = Object.create(null);
        }
        options.onRedirect?.({fromOrigin: url.origin, to: next.href, remaining: maxRedirects - hop - 1});
        url = next;
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw upstreamError();
    } finally {
      clearTimeout(timer);
    }
  }
}

export function siteOutbound(db:OutboundPolicyStore,{publicOnly = false}: {publicOnly?: boolean} = {}){
  return new OutboundClient(undefined,db,undefined,publicOnly);
}

// Send a bounded frame to a policy-checked TCP or TLS destination such as a syslog collector.
export async function sendOutboundFrame(db:OutboundPolicyStore,
  target:{host:string;port:number;secure:boolean},frame:Buffer,signal:AbortSignal) {
  const destination = await resolveOutboundSocket(db,target.host,target.port);
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal,AbortSignal.timeout(Math.min(destination.timeoutMs,5000))]);
  await new Promise<void>((resolve,reject)=>{
    const options = {host:destination.address,port:destination.port,signal:deadline};
    const connected = () => socket.end(frame);
    const socket:Socket = target.secure ? connectTls({
      ...options,minVersion:'TLSv1.2',servername:isIP(destination.host)?undefined:destination.host,
      checkServerIdentity:(_provided,cert)=>checkServerIdentity(destination.host,cert),
    },connected) : createConnection(options,connected);
    socket.once('error',reject);
    socket.once('close',error=>error ? reject(Error('Outbound socket closed with an error')) : resolve());
  });
}
