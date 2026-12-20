import {z} from 'zod';
import {sourceOutbound} from '../project-recovery-budget';
import type {OutboundOptions,OutboundResponse} from '../../../core/outbound';
import {rejectedRecord} from '../project-reports';
import {SourceFailure,type RecordProblem} from '../project-source';
import type {PeerSyncStore,StoredCredential,SyncSite} from '../sync-store';
import {checkStatus,invalid} from './source-http';
import {sourcePerson} from './source-people';

export {invalid,read} from './source-http';

const requestTimeout=10_000;
const maxPage=8*1024*1024;

// https://www.redmine.org/projects/redmine/wiki/Rest_api#Authentication
export class RedmineTransport {
  private readonly outbound;
  private served?:number;

  private constructor(readonly site:SyncSite,store:PeerSyncStore,private readonly key:string,private readonly signal:AbortSignal) {
    this.outbound=sourceOutbound(store.db.pool);
  }

  static connect(store:PeerSyncStore,site:SyncSite,credential:StoredCredential|undefined,signal:AbortSignal) {
    if (site.provider!=='redmine') throw new SourceFailure('unavailable');
    if (credential?.kind!=='token' || credential.email || credential.cloudId) throw new SourceFailure('authorization');
    return new RedmineTransport(site,store,credential.token,signal);
  }

  private options(options:OutboundOptions):OutboundOptions {
    this.signal.throwIfAborted();
    return {...options,headers:{...options.headers,'x-redmine-api-key':this.key,accept:'application/json'},maxRedirects:0,
      signal:AbortSignal.any([this.signal,AbortSignal.timeout(requestTimeout)])};
  }

  private observe(reply:OutboundResponse) {
    const served=Date.parse(String(reply.headers.date??''));
    if (Number.isFinite(served)) this.served=served;
  }

  // The source clock from the latest Date header, so overlapping windows ignore local clock skew.
  get clock() {return this.served??Date.now();}

  async reply(path:string) {
    const reply=await this.outbound.request(this.site.baseUrl+path,this.options({maxResponseBytes:maxPage}));
    this.observe(reply);
    return reply;
  }

  async json(path:string,hasCursor=false,siteWide=false) {
    const reply=await this.reply(path);
    if (siteWide && reply.status===403) throw new SourceFailure('authorization');
    checkStatus(reply,hasCursor);
    return parseBody(reply);
  }

  // Redmine answers 403 or 404 for a record the key cannot see. Only the record itself is missing then.
  async optional(path:string) {
    const reply=await this.reply(path);
    if ([403,404,410].includes(reply.status)) return undefined;
    checkStatus(reply);
    return parseBody(reply);
  }

  // https://www.redmine.org/projects/redmine/wiki/Rest_Issues#Updating-an-issue answers 204; a role without the
  // permission gets 403 and a rejected value 422.
  async write(path:string,body:unknown) {
    const reply=await this.outbound.request(this.site.baseUrl+path,this.options({method:'PUT',maxResponseBytes:maxPage,
      headers:{'content-type':'application/json'},body:JSON.stringify(body)}));
    this.observe(reply);
    if (reply.status===403) throw new SourceFailure('write-denied');
    checkStatus(reply);
  }

  async download(path:string,maxResponseBytes:number) {
    const {headers,signal}=this.options({});
    const reply=await this.outbound.download(this.site.baseUrl+path,{headers,signal,maxRedirects:0,maxResponseBytes});
    this.observe(reply);
    return reply;
  }
}

function parseBody(reply:OutboundResponse) {
  try {return JSON.parse(reply.body.toString('utf8')) as unknown;}
  catch {throw invalid();}
}

export const redmineId=z.number().int().positive().max(2147483647).transform(String);
export const redmineTime=z.string().max(48).refine(value=>Number.isFinite(Date.parse(value)))
  .transform(value=>new Date(value).toISOString());
export const redmineDate=z.string().date();
export const redmineName=z.string().max(255).transform(value=>value.replace(/[\0\p{Cs}]/gu,'�'));
export const redmineNamed=z.object({id:redmineId,name:redmineName});
export const redminePerson=redmineNamed.transform(({id,name})=>sourcePerson({id,names:[name],active:true}));
export const redmineMeta=z.object({total_count:z.number().int().nonnegative(),offset:z.number().int().nonnegative().optional(),
  limit:z.number().int().nonnegative().optional()});
export const redmineSecond=(time:number)=>new Date(time).toISOString().replace(/\.\d{3}Z$/u,'Z');

export function redmineProjectId(project:{id:string}) {
  if (!/^[1-9]\d{0,9}$/u.test(project.id) || Number(project.id)>2147483647) throw new SourceFailure('invalid-response');
  return project.id;
}

export function issueKey(projectKey:string,id:string) {
  return projectKey+'-'+id;
}

const projectKeyShape=/^[A-Z][A-Z0-9]{1,9}$/u;
// https://www.redmine.org/projects/redmine/wiki/Rest_Projects: identifiers use lower case letters, digits, dashes and
// underscores and may start with any of them. The key is offered as the destination key, so it takes the site's
// default format: a letter, then letters or digits, ten characters at most.
export function redmineProjectKey(identifier:string,id:string) {
  const words=identifier.toUpperCase().split(/[^A-Z0-9]+/u).filter(Boolean);
  const candidates=[...words.length>1?[words.map(word=>word[0]).join('')]:[],words.join('')]
    .map(candidate=>(/^[A-Z]/u.test(candidate)?candidate:'R'+candidate).slice(0,10));
  return candidates.find(candidate=>projectKeyShape.test(candidate))??'R'+id.slice(-9);
}

export function redmineRecords<T>(raw:unknown[],convert:(value:unknown)=>T) {
  const items:T[]=[],problems:RecordProblem[]=[];
  for (const [index,value] of raw.entries()) {
    try {items.push(convert(value));}
    catch (error) {
      if (error instanceof SourceFailure && error.reason!=='invalid-response') throw error;
      const id=value && typeof value==='object' && 'id' in value && Number.isSafeInteger(value.id)?String(value.id):'row-'+String(index+1);
      problems.push(rejectedRecord(id,error));
    }
  }
  return {items,problems};
}
