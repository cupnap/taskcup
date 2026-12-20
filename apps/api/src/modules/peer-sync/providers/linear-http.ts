import {z} from 'zod';
import {ApiError} from '../../../core';
import {sourceOutbound} from '../project-recovery-budget';
import type {OutboundResponse} from '../../../core/outbound';
import {SourceFailure} from '../project-source';
import {RequestShare} from '../request-share';
import {rejected} from './source-http';
import {notePause} from './source-pause';
import type {PeerSyncStore,StoredCredential} from '../sync-store';
import {sourcePerson} from './source-people';

// https://linear.app/developers/graphql and https://linear.app/developers/rate-limiting
export const linearEndpoints={
  api:()=>'https://api.linear.app/graphql',
  uploads:():readonly string[]=>['https://uploads.linear.app'],
};

const requestTimeout=10_000;
export const invalid=()=>new SourceFailure('invalid-response');
export const linearId=z.string().min(1).max(100).regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u);
export const timestamp=z.string().max(48).refine(v=>Number.isFinite(Date.parse(v)));
export const pageInfo=z.object({hasNextPage:z.boolean(),endCursor:z.string().min(1).max(4096).nullable()});
export const connection=<T extends z.ZodType>(node:T)=>z.object({nodes:z.array(node),pageInfo});
export const pageInfoFields='pageInfo { hasNextPage endCursor }';
export const userFields='id name email active';
export const personShape=z.object({id:linearId,name:z.string(),email:z.string(),active:z.boolean()})
  .transform(({id,name,email,active})=>sourcePerson({id,names:[name],email,active}));

export function read<S extends z.ZodType>(schema:S,raw:unknown):z.output<S> {
  const result=schema.safeParse(raw);
  if (!result.success) throw invalid();
  return result.data;
}

export function nextCursor(page:z.output<typeof pageInfo>,previous:string|null) {
  if (!page.hasNextPage) return null;
  if (!page.endCursor || page.endCursor===previous) throw invalid();
  return page.endCursor;
}

export function linearAuthorization(credential:StoredCredential|undefined) {
  if (credential?.kind!=='token' || credential.email || credential.cloudId) throw new SourceFailure('authorization');
  return credential.token.startsWith('lin_oauth_')?'Bearer '+credential.token:credential.token;
}

function retryAfter(headers:OutboundResponse['headers']) {
  const now=Date.parse(String(headers.date));
  const served=Number.isFinite(now)?now:Date.now();
  const value=headers['retry-after'];
  const reset=headers['x-ratelimit-requests-reset'];
  const ms=value && /^\d+$/u.test(value)?Number(value)*1000:value?Date.parse(value)-served:
    typeof reset==='string' && /^\d{1,15}$/u.test(reset)?Number(reset)-served:undefined;
  return typeof ms==='number' && Number.isSafeInteger(ms)?Math.max(0,ms):undefined;
}

function transportFailure(reply:Pick<OutboundResponse,'status'|'headers'>) {
  if (reply.status===401) return new SourceFailure('authorization');
  if (reply.status===429 || reply.status>=500) return new SourceFailure('retry',retryAfter(reply.headers));
}

const graphError=z.object({message:z.string().optional(),extensions:z.object({code:z.unknown(),type:z.unknown()}).partial().optional()});
type Classified='authorization'|'forbidden'|'retry'|'unavailable'|'input'|'other';
// Linear reports GraphQL failures in `errors[].extensions` with an upper-case `code` or a phrase `type`.
function classify(errors:unknown[]):Classified {
  const labels=errors.flatMap(raw=>{
    const error=graphError.safeParse(raw);
    if (!error.success) return [];
    const {code,type}=error.data.extensions??{};
    return [code,type,error.data.message].filter((v):v is string=>typeof v==='string').map(v=>v.toLowerCase().replace(/[\s_-]+/gu,' ').trim());
  });
  if (labels.some(v=>v==='ratelimited' || v==='rate limited')) return 'retry';
  if (labels.some(v=>v==='authentication error' || v==='unauthenticated')) return 'authorization';
  if (labels.some(v=>v==='forbidden')) return 'forbidden';
  if (labels.some(v=>v.startsWith('entity not found'))) return 'unavailable';
  if (labels.some(v=>v==='invalid input' || v==='input error' || v==='graphql validation failed')) return 'input';
  return 'other';
}

export class LinearClient {
  readonly requests=new RequestShare();
  private readonly outbound;
  private served?:number;
  constructor(store:PeerSyncStore,private readonly authorization:string,private readonly signal:AbortSignal) {
    this.outbound=sourceOutbound(store.db.pool);
  }

  private deadline() {
    this.signal.throwIfAborted();
    return AbortSignal.any([this.signal,AbortSignal.timeout(requestTimeout)]);
  }

  // The source clock from the latest Date header, so catch-up windows do not depend on the local clock.
  clock() {
    return this.served??Date.now();
  }

  async query<S extends z.ZodType>(document:string,variables:Record<string,unknown>,schema:S,hasCursor=false):Promise<z.output<S>> {
    return this.send(document,variables,schema,{denied:'authorization',input:hasCursor?'invalid-cursor':'invalid-response'});
  }

  // A key restricted to reading, or a team the account cannot edit, is refused as forbidden.
  async mutate<S extends z.ZodType>(document:string,variables:Record<string,unknown>,schema:S):Promise<z.output<S>> {
    return this.send(document,variables,schema,{denied:'write-denied',input:'invalid-response'});
  }

  private async send<S extends z.ZodType>(document:string,variables:Record<string,unknown>,schema:S,
    reasons:{denied:'authorization'|'write-denied';input:'invalid-cursor'|'invalid-response'}):Promise<z.output<S>> {
    this.requests.take();
    const reply=await this.outbound.request(linearEndpoints.api(),{method:'POST',maxRedirects:0,maxResponseBytes:8*1024*1024,
      signal:this.deadline(),headers:{authorization:this.authorization,'content-type':'application/json'},
      body:JSON.stringify({query:document,variables})});
    const served=Date.parse(String(reply.headers.date??''));
    if (Number.isFinite(served)) this.served=served;
    const failure=transportFailure(reply);
    if (failure) throw failure;
    let body:unknown;
    try {body=JSON.parse(reply.body.toString('utf8'));}
    catch {throw invalid();}
    const envelope=read(z.object({data:z.unknown().optional(),errors:z.array(z.unknown()).optional()}),body);
    if (envelope.errors?.length) {
      const kind=classify(envelope.errors);
      if (kind==='retry') throw new SourceFailure('retry',retryAfter(reply.headers));
      if (kind==='authorization' || kind==='unavailable') throw new SourceFailure(kind);
      if (kind==='forbidden') throw new SourceFailure(reasons.denied);
      throw new SourceFailure(kind==='input'?reasons.input:'invalid-response',undefined,kind==='input'?'graphql-input':'graphql-error');
    }
    if (reply.status===403) throw new SourceFailure(reasons.denied);
    if (reply.status<200 || reply.status>=300) throw rejected(reply.status);
    notePause(reply.headers);
    return read(schema,envelope.data);
  }

  private upload(raw:string) {
    let url:URL;
    try {url=new URL(raw);} catch {return;}
    if (url.username || url.password || !linearEndpoints.uploads().includes(url.origin)) return;
    return url.href;
  }

  isUpload(raw:string) {
    return this.upload(raw)!==undefined;
  }

  // Uploaded files accept the API credential. Other attachment URLs never receive it.
  async probe(raw:string) {
    const url=this.upload(raw);
    if (!url) throw new SourceFailure('unavailable');
    this.requests.take();
    const reply=await this.outbound.request(url,{headers:{authorization:this.authorization},maxRedirects:3,captureBytes:1,signal:this.deadline()});
    fileStatus(reply);
    const length=reply.headers['content-length'];
    const type=String(reply.headers['content-type']??'').split(';')[0]!.trim().toLowerCase();
    return {size:length && /^\d{1,15}$/u.test(length)?Number(length):undefined,
      mediaType:/^[a-z0-9!#$&^_.+-]{1,127}\/[a-z0-9!#$&^_.+-]{1,127}$/u.test(type)?type:'application/octet-stream'};
  }

  async download(raw:string,maxBytes:number) {
    const url=this.upload(raw);
    if (!url) throw new SourceFailure('unavailable');
    const reply=await this.outbound.download(url,{headers:{authorization:this.authorization},maxRedirects:3,
      maxResponseBytes:Math.max(1,maxBytes),signal:this.deadline()}).catch((error:unknown)=>{
      if (error instanceof ApiError && (error.getResponse() as {error:{code:string}}).error.code==='OUTBOUND_SIZE') throw new SourceFailure('retry');
      throw error;
    });
    fileStatus(reply);
    if (!reply.stream) throw invalid();
    return reply.stream;
  }
}

function fileStatus(reply:Pick<OutboundResponse,'status'|'headers'>) {
  const failure=transportFailure(reply);
  if (failure) throw failure;
  if ([403,404,410].includes(reply.status)) throw new SourceFailure('unavailable');
  if (reply.status<200 || reply.status>=300) throw rejected(reply.status);
}
