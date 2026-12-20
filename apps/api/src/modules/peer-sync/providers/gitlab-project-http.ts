import {z} from 'zod';
import {sourceOutbound} from '../project-recovery-budget';
import type {OutboundOptions,OutboundResponse} from '../../../core/outbound';
import {SourceFailure} from '../project-source';
import type {PeerSyncStore,SyncSite} from '../sync-store';
import {checkStatus,invalid,read} from './source-http';

const requestTimeout=10_000;
const pageBytes=8*1024*1024;
export const pageSize=100;
const fileRedirects=3;
export const gitlabId=z.number().int().positive().safe();
export const gitlabProjectId=z.string().regex(/^[1-9]\d{0,18}$/u);

function json(reply:OutboundResponse):unknown {
  try {return JSON.parse(reply.body.toString('utf8'));}
  catch {throw invalid();}
}

export function servedAt(reply:Pick<OutboundResponse,'headers'>) {
  const served=Date.parse(String(reply.headers.date??''));
  return Number.isFinite(served)?served:Date.now();
}

export function pageNumber(page:string|null) {
  if (page===null) return 1;
  if (!/^[1-9]\d{0,8}$/u.test(page)) throw new SourceFailure('invalid-cursor');
  return Number(page);
}

function nextPage(reply:OutboundResponse,current:number,received:number) {
  const header=reply.headers['x-next-page'];
  const value=Array.isArray(header)?header[0]:header;
  if (value===undefined) return received===pageSize?current+1:null;
  if (value==='') return null;
  if (!/^[1-9]\d{0,8}$/u.test(value) || Number(value)<=current) throw invalid();
  return Number(value);
}

// https://docs.gitlab.com/api/rest/authentication/ accepts personal, project and group tokens as a Bearer credential.
export class GitLabClient {
  private readonly outbound;
  private readonly api:string;
  private readonly graphqlUrl:string;
  constructor(readonly site:SyncSite,store:PeerSyncStore,private readonly token:string,private readonly signal:AbortSignal) {
    this.outbound=sourceOutbound(store.db.pool);
    this.api=site.baseUrl+'/api/v4';
    this.graphqlUrl=site.baseUrl+'/api/graphql';
  }

  private options(options:OutboundOptions):OutboundOptions {
    this.signal.throwIfAborted();
    return {...options,headers:{authorization:'Bearer '+this.token,accept:'application/json',...options.headers},
      maxRedirects:0,signal:AbortSignal.any([this.signal,AbortSignal.timeout(requestTimeout)])};
  }

  async reply(path:string) {
    const reply=await this.outbound.request(this.api+path,this.options({maxResponseBytes:pageBytes}));
    checkStatus(reply);
    return reply;
  }

  async get(path:string) {
    return json(await this.reply(path));
  }

  async page(path:string,params:URLSearchParams,page:number) {
    params.set('per_page',String(pageSize));
    params.set('page',String(page));
    const reply=await this.reply(path+'?'+params);
    const rows=read(z.array(z.unknown()).max(pageSize),json(reply));
    return {rows,next:nextPage(reply,page,rows.length),served:servedAt(reply)};
  }

  async *all(path:string,params:URLSearchParams) {
    let page:number|null=1;
    const seen=new Set<number>();
    while (page!==null) {
      if (seen.has(page)) throw invalid();
      seen.add(page);
      const result:{rows:unknown[];next:number|null}=await this.page(path,params,page);
      yield* result.rows;
      page=result.next;
    }
  }

  async graphql<S extends z.ZodType>(query:string,variables:Record<string,unknown>,schema:S):Promise<z.output<S>> {
    return (await this.graphqlParts(query,variables,schema)).data;
  }

  // An error with a path nulls only that field: the rest of the answer stays usable, and the failed top-level fields are named.
  async graphqlParts<S extends z.ZodType>(query:string,variables:Record<string,unknown>,schema:S):Promise<{data:z.output<S>;failed:Set<string>}> {
    const reply=await this.outbound.request(this.graphqlUrl,this.options({method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({query,variables}),maxResponseBytes:pageBytes}));
    checkStatus(reply);
    const result=read(z.object({data:z.unknown().optional(),errors:z.array(z.object({path:z.array(z.union([z.string(),z.number()])).optional()})).optional()}),json(reply));
    if (result.data==null || result.errors?.some(error=>!error.path?.length)) throw invalid();
    return {data:read(schema,result.data),failed:new Set(result.errors?.map(error=>String(error.path![0])))};
  }

  // https://docs.gitlab.com/api/rest/troubleshooting/: a token without the api scope or a role below the change is refused with 403.
  async write(path:string,body:Record<string,unknown>) {
    const reply=await this.outbound.request(this.api+path,this.options({method:'PUT',headers:{'content-type':'application/json'},
      body:JSON.stringify(body),maxResponseBytes:pageBytes}));
    if (reply.status===403) throw new SourceFailure('write-denied');
    checkStatus(reply);
    return json(reply);
  }

  // Endpoints answered only for some token kinds: a refusal leaves the answer unknown.
  async optional(path:string) {
    const reply=await this.outbound.request(this.api+path,this.options({maxResponseBytes:pageBytes}));
    if (reply.status===429 || reply.status>=500) checkStatus(reply);
    return reply.status>=200 && reply.status<300?json(reply):undefined;
  }

  // Uploads kept in object storage answer with a redirect to a signed address; credentials stay on the GitLab origin.
  async headers(path:string) {
    const reply=await this.outbound.request(this.api+path,{...this.options({captureBytes:1}),maxRedirects:fileRedirects});
    checkStatus(reply);
    return reply.headers;
  }

  async stream(path:string,maxResponseBytes:number) {
    const reply=await this.outbound.download(this.api+path,{...this.options({}),maxRedirects:fileRedirects,maxResponseBytes});
    checkStatus(reply);
    if (!reply.stream) throw invalid();
    return reply.stream;
  }
}
