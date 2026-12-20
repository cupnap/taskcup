import {z} from 'zod';
import {sourceOutbound} from '../project-recovery-budget';
import type {OutboundOptions,OutboundResponse} from '../../../core/outbound';
import {findingProject,SourceFailure,type SourceProject} from '../project-source';
import type {PeerSyncStore,SyncSite} from '../sync-store';
import {markUnread,rateLimit,resourceLimit} from './github-connections';
import {invalid,read,rejected} from './source-http';
import {notePause} from './source-pause';

const requestTimeout=10_000;
const maxResponseBytes=16*1024*1024;
const secondaryLimitWaitMs=60_000;
export const githubPageSize=50;

const repositoryId=z.string().regex(/^[1-9]\d{0,18}$/u);
const repositoryName=z.string().max(240).regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,140}$/u)
  .refine(name=>!/\/\.{1,2}$/u.test(name));
const locatedRepository=z.object({id:z.number().int().positive().safe(),full_name:repositoryName});

export const githubEndpoint={api:(site:SyncSite)=>site.baseUrl};

export type GitHubReply={body:unknown;next:boolean;served:number|undefined};

function header(reply:Pick<OutboundResponse,'headers'>,name:string) {
  const value=reply.headers[name];
  return Array.isArray(value)?value[0]:value;
}

function servedAt(reply:Pick<OutboundResponse,'headers'>) {
  const served=Date.parse(String(header(reply,'date')??''));
  return Number.isFinite(served)?served:undefined;
}

function rateLimitWait(reply:OutboundResponse) {
  const retry=header(reply,'retry-after');
  const now=servedAt(reply)??Date.now();
  if (retry && /^\d{1,9}$/u.test(retry)) return Number(retry)*1000;
  if (retry) {
    const at=Date.parse(retry);
    if (Number.isFinite(at)) return Math.max(0,at-now);
  }
  const reset=header(reply,'x-ratelimit-reset');
  if (header(reply,'x-ratelimit-remaining')==='0' && reset && /^\d{1,12}$/u.test(reset)) return Math.max(0,Number(reset)*1000-now);
  if (reply.status===429 || /rate limit/iu.test(reply.body.toString('utf8',0,2048))) return secondaryLimitWaitMs;
}

export function checkGitHubStatus(reply:OutboundResponse,hasCursor=false) {
  if (reply.status===401) throw new SourceFailure('authorization');
  if (reply.status===403 || reply.status===429) {
    const wait=rateLimitWait(reply);
    if (wait!==undefined) throw new SourceFailure('retry',wait,rateLimit);
    throw new SourceFailure('unavailable');
  }
  if ([301,404,410].includes(reply.status)) throw new SourceFailure('unavailable');
  if (reply.status>=500) {
    const retry=header(reply,'retry-after');
    throw new SourceFailure('retry',retry && /^\d{1,9}$/u.test(retry)?Number(retry)*1000:undefined);
  }
  if (hasCursor && reply.status===422) throw new SourceFailure('invalid-cursor');
  if (reply.status<200 || reply.status>=300) throw rejected(reply.status);
  notePause(reply.headers);
}

const graphqlReply=z.object({data:z.unknown().optional(),errors:z.array(z.object({type:z.string().optional(),message:z.string().optional(),
  path:z.array(z.union([z.string(),z.number()])).optional()})).optional()});

export type GitHubRepository={owner:string;name:string;fullName:string;path:string};

export class GitHubClient {
  private readonly outbound;
  private readonly repositories=new Map<string,Promise<GitHubRepository>>();
  readonly api:string;
  private readonly graphqlUrl:string;

  constructor(store:PeerSyncStore,site:SyncSite,private readonly token:string,private readonly signal:AbortSignal) {
    this.outbound=sourceOutbound(store.db.pool);
    this.api=githubEndpoint.api(site).replace(/\/+$/u,'');
    this.graphqlUrl=/\/api\/v3$/u.test(this.api)?this.api.replace(/\/v3$/u,'/graphql'):this.api+'/graphql';
  }

  private options(options:OutboundOptions={}):OutboundOptions {
    this.signal.throwIfAborted();
    return {...options,maxRedirects:0,maxResponseBytes,signal:AbortSignal.any([this.signal,AbortSignal.timeout(requestTimeout)]),
      headers:{authorization:'Bearer '+this.token,accept:'application/vnd.github+json','user-agent':'Taskcup',
        'x-github-api-version':'2022-11-28',...options.headers}};
  }

  // A renamed or transferred repository answers its old path with a redirect. Its numeric ID stays,
  // and every path and URL check uses the current name read by that ID.
  repository(project:SourceProject):Promise<GitHubRepository> {
    let found=this.repositories.get(project.id);
    if (!found) {
      found=this.locate(read(repositoryId,project.id)).then(body=>{
        const repo=read(locatedRepository,body);
        if (String(repo.id)!==project.id) throw invalid();
        const [owner,name]=repo.full_name.split('/') as [string,string];
        return {owner,name,fullName:repo.full_name,path:'/repos/'+encodeURIComponent(owner)+'/'+encodeURIComponent(name)};
      });
      found.catch(()=>this.repositories.delete(project.id));
      this.repositories.set(project.id,found);
    }
    return found;
  }

  private async locate(id:string) {
    return (await findingProject(()=>this.get('/repositories/'+id))).body;
  }

  async raw(path:string) {
    return this.outbound.request(this.api+path,this.options());
  }

  async find(path:string) {
    const reply=await this.raw(path);
    if (reply.status===404 || reply.status===410) return undefined;
    return this.parse(reply);
  }

  async get(path:string,hasCursor=false):Promise<GitHubReply> {
    return this.parse(await this.raw(path),hasCursor);
  }

  // Reads a resource with the scopes GitHub reports for a classic token. Fine-grained and app tokens have
  // permissions instead of scopes and send no list or an empty one: their right to write is not known here.
  async inspect(path:string) {
    const reply=await this.raw(path);
    const scopes=String(header(reply,'x-oauth-scopes')??'').split(',').map(scope=>scope.trim()).filter(Boolean);
    return {...this.parse(reply),scopes:scopes.length?scopes:undefined};
  }

  async write(method:'PATCH'|'POST',path:string,body:unknown):Promise<GitHubReply> {
    const reply=await this.outbound.request(this.api+path,this.options({method,headers:{'content-type':'application/json'},body:JSON.stringify(body)}));
    if (reply.status===403 && rateLimitWait(reply)===undefined) throw new SourceFailure('write-denied');
    return this.parse(reply);
  }

  private parse(reply:OutboundResponse,hasCursor=false):GitHubReply {
    checkGitHubStatus(reply,hasCursor);
    let body:unknown;
    try {body=JSON.parse(reply.body.toString('utf8'));}
    catch {throw invalid();}
    const link=header(reply,'link');
    return {body,next:typeof link==='string' && /;\s*rel="next"/u.test(link),served:servedAt(reply)};
  }

  async graphql(query:string,variables:Record<string,unknown>) {
    const reply=await this.outbound.request(this.graphqlUrl,this.options({method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({query,variables})}));
    checkGitHubStatus(reply);
    let raw:unknown;
    try {raw=JSON.parse(reply.body.toString('utf8'));}
    catch {throw invalid();}
    const result=read(graphqlReply,raw);
    const types=new Set(result.errors?.map(error=>error.type));
    if (types.has('RATE_LIMITED')) throw new SourceFailure('retry',rateLimitWait(reply)??secondaryLimitWaitMs,rateLimit);
    // https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api#resource-limitations: the answer is
    // cut off without telling where.
    if (types.has('RESOURCE_LIMITS_EXCEEDED')) throw new SourceFailure('unavailable',undefined,resourceLimit);
    // Scopes, permissions and schema support differ between tokens and GitHub Enterprise Server versions.
    // An error with a path nulls only that part of the data; the rest of the answer stays usable.
    const partial=result.data!=null && result.errors?.every(error=>error.path?.length);
    if (result.errors?.length && !partial) throw new SourceFailure('unavailable');
    if (result.data===undefined || result.data===null) throw invalid();
    return markUnread(result.data,result.errors??[]);
  }
}


export function pageNumber(page:string|null) {
  if (page===null) return 1;
  if (!/^[1-9]\d{0,5}$/u.test(page)) throw new SourceFailure('invalid-cursor');
  return Number(page);
}
