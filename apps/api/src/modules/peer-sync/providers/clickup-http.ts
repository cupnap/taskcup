import {replyJson} from './writeback-text';
import {z} from 'zod';
import type {IncomingHttpHeaders} from 'node:http';
import {sourceOutbound} from '../project-recovery-budget';
import {SourceFailure,type SourcePerson} from '../project-source';
import {RequestShare} from '../request-share';
import {rejected} from './source-http';
import {notePause,pauseFor} from './source-pause';
import {sourcePerson} from './source-people';
import type {PeerSyncStore,StoredCredential,SyncSite} from '../sync-store';

type Query=Record<string,string|number|boolean|readonly string[]|undefined>;
const requestTimeout=15_000;
const maxResponseBytes=8*1024*1024;

export const invalid=()=>new SourceFailure('invalid-response');
export const count=z.number().int().safe().nonnegative();
export const numericId=z.string().regex(/^[1-9]\d{0,19}$/u);
export const taskId=z.string().regex(/^[0-9a-z]{1,40}$/u);
// Comments, files and time entries.
export const recordId=z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/u);
export const millis=z.union([z.string().regex(/^\d{1,15}$/u).transform(Number),count]);
export const nullableMillis=millis.nullable();
export const label=z.string().min(1).max(1024).regex(/^[^\0\p{Cc}]+$/u);
export const user=z.object({id:z.number().int().safe(),username:z.string().nullish(),email:z.string().nullish()})
  .transform(({id,username,email}):SourcePerson=>sourcePerson({id:String(id),names:[username],email,active:true}));

export const isoTime=(value:number)=>new Date(value).toISOString();

export function read<S extends z.ZodType>(schema:S,raw:unknown):z.output<S> {
  const result=schema.safeParse(raw);
  if (!result.success) throw invalid();
  return result.data;
}

export function clickUpAuthorization(token:string) {
  return token.startsWith('pk_')?token:'Bearer '+token;
}

function retryAfter(headers:IncomingHttpHeaders) {
  const served=Date.parse(String(headers.date??''));
  const now=Number.isFinite(served)?served:Date.now();
  const after=headers['retry-after'];
  const reset=headers['x-ratelimit-reset'];
  const ms=after && /^\d+$/u.test(after)?Number(after)*1000
    :after?Date.parse(after)-now
    :typeof reset==='string' && /^\d{1,12}$/u.test(reset)?Number(reset)*1000-now:undefined;
  return ms!==undefined && Number.isSafeInteger(ms)?Math.max(0,ms):undefined;
}

export function checkStatus(status:number,headers:IncomingHttpHeaders) {
  if (status===401) throw new SourceFailure('authorization');
  if ([403,404,410].includes(status)) throw new SourceFailure('unavailable');
  if (status===429 || status>=500) {
    const wait=retryAfter(headers);
    // What was read before a refusal is kept, and the wait it asks for must not be lost with the failure.
    pauseFor(wait);
    throw new SourceFailure('retry',wait);
  }
  if (status<200 || status>=300) throw rejected(status);
  notePause(headers);
}

export type ClickUpReader=Pick<ClickUpClient,'get'>;
export class ClickUpClient {
  readonly requests=new RequestShare();
  private readonly outbound;
  private readonly api:string;
  private constructor(store:PeerSyncStore,readonly site:SyncSite,private readonly authorization:string,private readonly signal:AbortSignal) {
    this.outbound=sourceOutbound(store.db.pool);
    this.api=site.baseUrl.replace(/\/+$/u,'')+'/api/v2';
  }

  static connect(store:PeerSyncStore,site:SyncSite,credential:StoredCredential|undefined,signal:AbortSignal) {
    if (site.provider!=='clickup') throw new SourceFailure('unavailable');
    if (credential?.kind!=='token') throw new SourceFailure('authorization');
    return new ClickUpClient(store,site,clickUpAuthorization(credential.token),signal);
  }

  private headers(url:URL):Record<string,string> {
    this.signal.throwIfAborted();
    return url.origin===new URL(this.api).origin?{authorization:this.authorization}:{};
  }

  async exchange(path:string,query:Query={}) {
    const url=new URL(this.api+path);
    for (const [key,value] of Object.entries(query)) {
      if (value===undefined) continue;
      if (Array.isArray(value)) for (const item of value) url.searchParams.append(key,item);
      else url.searchParams.set(key,String(value));
    }
    this.requests.take();
    const reply=await this.outbound.request(url.href,{headers:this.headers(url),maxRedirects:0,maxResponseBytes,
      signal:AbortSignal.any([this.signal,AbortSignal.timeout(requestTimeout)])});
    checkStatus(reply.status,reply.headers);
    let body:unknown;
    try {body=JSON.parse(reply.body.toString('utf8'));}
    catch {throw invalid();}
    const served=Date.parse(String(reply.headers.date??''));
    return {body,served:Number.isFinite(served)?served:undefined};
  }

  // ClickUp answers 401 both for a revoked token and for a task the user may not edit. A readable account tells them apart.
  async write(path:string,body:Record<string,unknown>):Promise<unknown> {
    const url=new URL(this.api+path);
    const reply=await this.outbound.request(url.href,{method:'PUT',headers:{...this.headers(url),'content-type':'application/json'},
      body:JSON.stringify(body),maxRedirects:0,maxResponseBytes,signal:AbortSignal.any([this.signal,AbortSignal.timeout(requestTimeout)])});
    if (reply.status===401 || reply.status===403) {
      await this.exchange('/user');
      throw new SourceFailure('write-denied');
    }
    checkStatus(reply.status,reply.headers);
    return replyJson(reply.body);
  }

  async get(path:string,query?:Query) {
    return (await this.exchange(path,query)).body;
  }

  // The source clock, read from the API's Date header, bounds each incremental window. The header has whole seconds, and the
  // tasks of the current one have to fall inside the window.
  async clock() {
    const {served}=await this.exchange('/user');
    return served===undefined?Date.now():served+999;
  }

  async download(location:string,maxBytes:number) {
    let url:URL;
    try {url=new URL(location);} catch {throw invalid();}
    if (!['https:','http:'].includes(url.protocol) || url.username || url.password || url.protocol==='http:' && new URL(this.api).protocol==='https:')
      throw invalid();
    const reply=await this.outbound.download(url.href,{headers:this.headers(url),maxRedirects:3,maxResponseBytes:Math.max(1,maxBytes),
      signal:AbortSignal.any([this.signal,AbortSignal.timeout(requestTimeout)])});
    if (reply.status===401 || reply.status===403) throw new SourceFailure('unavailable');
    checkStatus(reply.status,reply.headers);
    if (!reply.stream) throw invalid();
    return reply.stream;
  }
}
