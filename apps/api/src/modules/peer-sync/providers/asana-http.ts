import {replyFields,replyJson} from './writeback-text';
import {z} from 'zod';
import {sourceOutbound} from '../project-recovery-budget';
import {rejectedRecord} from '../project-reports';
import {SourceFailure,type RecordProblem,type SourcePerson} from '../project-source';
import {RequestShare} from '../request-share';
import type {PeerSyncStore,SyncSite} from '../sync-store';
import {checkStatus,invalid,read} from './source-http';
import {sourcePerson} from './source-people';

const requestTimeout=10_000;
const maxResponseBytes=8*1024*1024;
export const pageLimit='100';
export const gid=z.string().regex(/^[1-9]\d{0,29}$/u);
const offsetToken=z.string().min(1).max(4096);
const envelope=z.object({data:z.unknown()});
const pageShape=z.object({data:z.array(z.unknown()),next_page:z.object({offset:offsetToken}).nullish()});
const syncShape=z.object({sync:offsetToken});
const eventsShape=syncShape.extend({data:z.array(z.unknown()),has_more:z.boolean().optional()});
const forbiddenText=/[\u0000-\u001f\u007f\p{Cs}]/gu;

export const label=(value:string|undefined,fallback:string)=>
  value?.replace(forbiddenText,' ').trim().slice(0,255)||fallback;

export const userShape=z.object({gid,name:z.string().nullish(),email:z.string().nullish()})
  .transform(({gid:id,name,email}):SourcePerson=>sourcePerson({id,names:[label(name??undefined,id)],email,active:true}));

export const present=<T>(item:T|null):item is T=>item!==null;

export function asanaTaskUrl(base:string,task:string) {
  return gid.safeParse(task).success?new URL('/0/0/'+task,base).href:null;
}

export function asanaRecords<T>(raw:unknown[],convert:(value:unknown)=>T) {
  const items:T[]=[],problems:RecordProblem[]=[];
  for (const [index,value] of raw.entries()) {
    try {items.push(convert(value));}
    catch (error) {
      if (error instanceof SourceFailure && error.reason!=='invalid-response') throw error;
      const id=gid.safeParse(value && typeof value==='object' && 'gid' in value?value.gid:undefined);
      problems.push(rejectedRecord(id.success?id.data:'row-'+String(index+1),error));
    }
  }
  return {items,problems};
}

type Query=Record<string,string|null|undefined>;
// served is the time on Asana's clock when the token was issued.
export type AsanaEvents={served:number} & ({expired:true;sync:string}|{expired:false;sync:string;data:unknown[];more:boolean});

export class AsanaClient {
  readonly requests=new RequestShare();
  private readonly outbound;
  private readonly api:string;
  constructor(store:PeerSyncStore,site:SyncSite,private readonly token:string,private readonly signal:AbortSignal) {
    this.outbound=sourceOutbound(store.db.pool);
    this.api=site.baseUrl.replace(/\/+$/u,'')+'/api/1.0';
  }

  private request(path:string,query:Query,body?:unknown) {
    this.signal.throwIfAborted();
    this.requests.take();
    const params=new URLSearchParams(Object.entries(query).filter((entry):entry is [string,string]=>typeof entry[1]==='string'));
    return this.outbound.request(this.api+path+(params.size?'?'+params:''),{
      ...body!==undefined&&{method:'PUT' as const,body:JSON.stringify(body)},
      headers:{authorization:'Bearer '+this.token,accept:'application/json',...body!==undefined&&{'content-type':'application/json'}},
      maxRedirects:0,maxResponseBytes,signal:AbortSignal.any([this.signal,AbortSignal.timeout(requestTimeout)])});
  }

  private static json(body:Buffer):unknown {
    try {return JSON.parse(body.toString('utf8')) as unknown;}
    catch {throw invalid();}
  }

  async get(path:string,query:Query={},hasCursor=false) {
    const reply=await this.request(path,query);
    // Premium-only endpoints answer 402 on free workspaces.
    if (reply.status===402) throw new SourceFailure('unavailable');
    checkStatus(reply,hasCursor);
    return read(envelope,AsanaClient.json(reply.body)).data;
  }

  // https://developers.asana.com/docs/errors answers 401 for a missing or revoked token and 403 for a write the user may not make.
  async write(path:string,data:Record<string,unknown>,query:Query):Promise<unknown> {
    const reply=await this.request(path,query,{data});
    if (reply.status===403) throw new SourceFailure('write-denied');
    checkStatus(reply);
    return replyFields(replyJson(reply.body)).data;
  }

  async page(path:string,query:Query,offset:string|null) {
    const reply=await this.request(path,{limit:pageLimit,...query,...offset!==null&&{offset}});
    if (reply.status===402) throw new SourceFailure('unavailable');
    checkStatus(reply,offset!==null);
    const page=read(pageShape,AsanaClient.json(reply.body));
    const next=page.next_page?.offset??null;
    if (next!==null && next===offset) throw invalid();
    return {data:page.data,next};
  }

  async all(path:string,query:Query,limit=100) {
    const rows:unknown[]=[];
    let offset:string|null=null;
    for (let pages=0;pages<limit;pages++) {
      const page:{data:unknown[];next:string|null}=await this.page(path,query,offset);
      rows.push(...page.data);
      if (page.next===null) return rows;
      offset=page.next;
    }
    throw new SourceFailure('incomplete-search');
  }

  // A request without a current sync token answers 412 and carries the token for the next request.
  async events(resource:string,sync:string|null):Promise<AsanaEvents> {
    const reply=await this.request('/events',{resource,sync});
    const date=Date.parse(String(reply.headers.date??''));
    const served=Number.isFinite(date)?date:Date.now();
    if (reply.status===412) return {served,expired:true,sync:read(syncShape,AsanaClient.json(reply.body)).sync};
    checkStatus(reply);
    const page=read(eventsShape,AsanaClient.json(reply.body));
    return {served,expired:false,sync:page.sync,data:page.data,more:page.has_more===true};
  }

  // Asana signs download URLs for a short time; the signature replaces the API token.
  download(url:string,maxBytes:number) {
    return this.outbound.download(url,{maxRedirects:3,maxResponseBytes:maxBytes,
      signal:AbortSignal.any([this.signal,AbortSignal.timeout(requestTimeout*6)])});
  }
}
