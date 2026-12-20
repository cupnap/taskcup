import {z} from 'zod';
import {sourceOutbound} from '../project-recovery-budget';
import {SourceFailure,type SourcePerson} from '../project-source';
import type {PeerSyncStore,SyncSite} from '../sync-store';
import {checkStatus,invalid,read} from './source-http';
import {sourcePerson} from './source-people';

const requestTimeout=10_000;
const maxPageBytes=8*1024*1024;
export const pageSize=50;

export const entityId=z.string().min(1).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u);
export const millis=z.number().int().safe().nonnegative();
export const instant=millis.transform(value=>new Date(value).toISOString());
export const day=millis.transform(value=>new Date(value).toISOString().slice(0,10));
const name=z.string().min(1).max(255).regex(/^[^\0\p{Cc}]+$/u);
export const named=z.object({id:entityId,name});

export const personFields='id,login,fullName,email,banned';
export const person=z.object({id:entityId,login:z.string().nullish(),fullName:z.string().nullish(),email:z.string().nullish(),banned:z.boolean().nullish()})
  .transform(({id,login,fullName,email,banned}):SourcePerson=>{
    return sourcePerson({id,names:[fullName,login].filter(value=>name.safeParse(value).success),email,active:banned!==true});
  });

export const visibilityFields='permittedGroups(id),permittedUsers(id)';
const reference=z.array(z.object({id:entityId}));
export const visibility=z.object({$type:z.string().optional(),permittedGroups:reference.nullish(),permittedUsers:reference.nullish()}).nullish();
// An empty limited audience grants access to everyone who can read the issue.
export function limited(value:z.infer<typeof visibility>) {
  if (!value || value.$type!=='LimitedVisibility') return false;
  return value.permittedGroups?.length!==0 || value.permittedUsers?.length!==0;
}

export const projectShape=z.object({id:entityId,shortName:z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/u).max(250),name});
export const projectFields='id,shortName,name';

export class YouTrackClient {
  private readonly outbound;
  private readonly base:URL;
  served?:number;

  constructor(store:PeerSyncStore,site:SyncSite,private readonly token:string,private readonly signal:AbortSignal) {
    this.outbound=sourceOutbound(store.db.pool);
    this.base=new URL(site.baseUrl.replace(/\/?$/u,'/'));
  }


  private options(maxResponseBytes:number) {
    this.signal.throwIfAborted();
    return {headers:{authorization:'Bearer '+this.token,accept:'application/json'},maxRedirects:0,maxResponseBytes,
      signal:AbortSignal.any([this.signal,AbortSignal.timeout(requestTimeout)])};
  }

  private url(path:string,params?:URLSearchParams) {
    const url=new URL('api/'+path,this.base);
    if (params) url.search=params.toString();
    return url.href;
  }

  async get(path:string,params:URLSearchParams,hasCursor=false):Promise<unknown> {
    const reply=await this.outbound.request(this.url(path,params),this.options(maxPageBytes));
    const served=Date.parse(String(reply.headers.date??''));
    if (Number.isFinite(served)) this.served=served;
    checkStatus(reply,hasCursor);
    try {return JSON.parse(reply.body.toString('utf8')) as unknown;}
    catch {throw invalid();}
  }

  // https://www.jetbrains.com/help/youtrack/devportal/operations-api-issues.html: an account without Update Issue is refused with 403.
  async post(path:string,params:URLSearchParams,body:unknown):Promise<unknown> {
    const options=this.options(maxPageBytes);
    const reply=await this.outbound.request(this.url(path,params),{...options,method:'POST',
      headers:{...options.headers,'content-type':'application/json'},body:JSON.stringify(body)});
    if (reply.status===403) throw new SourceFailure('write-denied');
    checkStatus(reply);
    try {return JSON.parse(reply.body.toString('utf8')) as unknown;}
    catch {throw invalid();}
  }

  async page<S extends z.ZodType>(path:string,fields:string,skip:number,schema:S,extra:Record<string,string>={},hasCursor=false) {
    const params=new URLSearchParams({...extra,fields,$top:String(pageSize),$skip:String(skip)});
    const rows=read(z.array(z.unknown()).max(pageSize),await this.get(path,params,hasCursor));
    return {rows,items:rows.map(row=>read(schema,row)),more:rows.length===pageSize};
  }

  async all<S extends z.ZodType>(path:string,fields:string,schema:S,extra:Record<string,string>={}) {
    const items:z.output<S>[]=[];
    for (let skip=0;;) {
      const page=await this.page(path,fields,skip,schema,extra);
      items.push(...page.items);
      if (!page.more) return items;
      skip+=page.rows.length;
    }
  }

  // File URLs are relative to the server and carry their own signature.
  fileUrl(location:string) {
    let url:URL;
    try {url=new URL(location,this.base);} catch {throw invalid();}
    if (url.origin!==this.base.origin || url.username || url.password) throw invalid();
    if (location.startsWith('/') && !url.pathname.startsWith(this.base.pathname)) url=new URL(this.base.pathname.replace(/\/$/u,'')+url.pathname+url.search,this.base);
    return url.href;
  }

  async download(location:string,maxResponseBytes:number) {
    const reply=await this.outbound.download(this.fileUrl(location),{...this.options(maxResponseBytes),maxRedirects:3});
    checkStatus(reply);
    if (!reply.stream) throw invalid();
    return reply.stream;
  }
}
