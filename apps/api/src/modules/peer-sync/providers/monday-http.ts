import {Readable} from 'node:stream';
import {z} from 'zod';
import {sourceOutbound} from '../project-recovery-budget';
import {dailyLimit,SourceFailure} from '../project-source';
import type {PeerSyncStore,StoredCredential,SyncSite} from '../sync-store';
import {checkStatus,invalid,read} from './source-http';

export const mondayApiVersion='2026-10';
const requestTimeout=30_000;
const maxResponseBytes=16*1024*1024;
const throttled=new Set(['COMPLEXITY_BUDGET_EXHAUSTED','Rate Limit Exceeded','RATE_LIMIT_EXCEEDED','maxConcurrencyExceeded',
  'IP_RATE_LIMIT_EXCEEDED','API_TEMPORARILY_BLOCKED','Minute limit rate exceeded','Concurrency limit exceeded']);
const denied=new Set(['UserUnauthorizedException','USER_ACCESS_DENIED','missingRequiredPermissions','Unauthorized','USER_UNAUTHORIZED']);
const missing=new Set(['InvalidBoardIdException','InvalidItemIdException','ResourceNotFoundException']);
const partial=new Set(['ASSET_UNAVAILABLE']);

const problem=z.object({message:z.string().optional(),error_code:z.string().optional(),
  extensions:z.object({code:z.string().optional(),retry_in_seconds:z.number().nonnegative().optional()}).passthrough().optional()}).passthrough();
const envelope=z.object({data:z.unknown().optional(),errors:z.array(problem).optional()}).passthrough();

// The GraphQL endpoint lives on api.monday.com for every account address; other origins serve a compatible gateway.
export function mondayApiOrigin(baseUrl:string) {
  const url=new URL(baseUrl);
  return url.hostname==='monday.com' || url.hostname.endsWith('.monday.com')?'https://api.monday.com':url.origin;
}

function retryAfter(headers:Record<string,string|string[]|undefined>) {
  const value=headers['retry-after'];
  return typeof value==='string' && /^\d{1,6}$/u.test(value)?Number(value)*1000:undefined;
}

// https://developer.monday.com/api-reference/docs/rate-limits: the daily call limit "resets at midnight UTC". The extra
// minute leaves room for clocks that differ.
function untilReset() {
  const reset=new Date();
  return reset.setUTCHours(24,1,0,0)-Date.now();
}

function failure(errors:z.infer<typeof problem>[],headers:Record<string,string|string[]|undefined>,paged:boolean,limited=false,write=false) {
  const codes=errors.map(error=>error.extensions?.code??error.error_code??error.message??'');
  const wait=errors.map(error=>error.extensions?.retry_in_seconds).find(value=>value!==undefined);
  if (codes.includes('DAILY_LIMIT_EXCEEDED')) return new SourceFailure('retry',untilReset(),dailyLimit);
  if (limited || wait!==undefined || codes.some(code=>throttled.has(code))) return new SourceFailure('retry',wait!==undefined?Math.ceil(wait*1000):retryAfter(headers));
  const refused=codes.filter(code=>denied.has(code));
  if (refused.length) return new SourceFailure(write && !refused.includes('Unauthorized')?'write-denied':'authorization');
  if (codes.some(code=>missing.has(code))) return new SourceFailure('unavailable');
  if (paged && errors.some(error=>/cursor/iu.test(error.message??'')||/cursor/iu.test(error.extensions?.code??''))) return new SourceFailure('invalid-cursor');
  return invalid();
}

export class MondayClient {
  private readonly outbound;
  private readonly endpoint:string;
  sent=0;

  constructor(store:PeerSyncStore,readonly site:SyncSite,private readonly token:string,private readonly signal:AbortSignal) {
    this.outbound=sourceOutbound(store.db.pool);
    this.endpoint=mondayApiOrigin(site.baseUrl)+'/v2';
  }

  static connect(store:PeerSyncStore,site:SyncSite,credential:StoredCredential|undefined,signal:AbortSignal) {
    if (site.provider!=='monday') throw new SourceFailure('unavailable');
    if (credential?.kind!=='token' || credential.email || credential.cloudId) throw new SourceFailure('authorization');
    return new MondayClient(store,site,credential.token,signal);
  }

  async query<S extends z.ZodType>(schema:S,query:string,variables:Record<string,unknown>,paged=false):Promise<z.output<S>> {
    return this.send(schema,query,variables,paged,false);
  }

  // https://developer.monday.com/api-reference/docs/errors: a token that may read but not edit gets UserUnauthorizedException
  // or missingRequiredPermissions; only an unauthenticated token is a broken connection.
  async mutate<S extends z.ZodType>(schema:S,query:string,variables:Record<string,unknown>):Promise<z.output<S>> {
    return this.send(schema,query,variables,false,true);
  }

  private async send<S extends z.ZodType>(schema:S,query:string,variables:Record<string,unknown>,paged:boolean,write:boolean):Promise<z.output<S>> {
    this.signal.throwIfAborted();
    this.sent++;
    const reply=await this.outbound.request(this.endpoint,{method:'POST',maxRedirects:0,maxResponseBytes,
      headers:{authorization:this.token,'api-version':mondayApiVersion,'content-type':'application/json'},
      body:JSON.stringify({query,variables}),signal:AbortSignal.any([this.signal,AbortSignal.timeout(requestTimeout)])});
    if (reply.status===423) throw new SourceFailure('retry',retryAfter(reply.headers));
    let body:unknown;
    try {body=JSON.parse(reply.body.toString('utf8'));}
    catch {body=undefined;}
    const parsed=envelope.safeParse(body);
    const errors=parsed.success?parsed.data.errors??[]:[];
    if (reply.status===401 || reply.status===403 && !write) throw new SourceFailure('authorization');
    if (reply.status===403) throw new SourceFailure('write-denied');
    if (reply.status!==200 && reply.status!==429 && reply.status<500 && errors.length) throw failure(errors,reply.headers,paged,false,write);
    if (reply.status===429) throw failure(errors,reply.headers,paged,true);
    checkStatus(reply,paged);
    if (!parsed.success) throw invalid();
    const blocking=errors.filter(error=>!partial.has(error.extensions?.code??''));
    if (blocking.length || parsed.data.data==null) throw failure(blocking.length?blocking:errors,reply.headers,paged,false,write);
    return read(schema,parsed.data.data);
  }

  // Asset links are pre-signed for an hour and never receive the account token.
  async download(url:string,size:number):Promise<Readable> {
    this.signal.throwIfAborted();
    const reply=await this.outbound.download(url,{maxRedirects:3,maxResponseBytes:Math.max(1,size),
      signal:AbortSignal.any([this.signal,AbortSignal.timeout(requestTimeout)])});
    if (reply.status===403 || reply.status===404) throw new SourceFailure('retry');
    checkStatus(reply);
    const bytes=reply.stream;
    if (!bytes) throw invalid();
    async function* exact(stream:Readable) {
      let received=0;
      for await (const chunk of stream) {
        received+=Buffer.byteLength(chunk as Buffer);
        if (received>size) throw invalid();
        yield chunk as Buffer;
      }
      if (received!==size) throw new SourceFailure('retry');
    }
    return Readable.from(exact(bytes),{objectMode:false});
  }
}
