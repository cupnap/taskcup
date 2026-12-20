import {z} from 'zod';
import {ApiError} from '../../../core';
import type {OutboundOptions,OutboundResponse} from '../../../core/outbound';
import {sourceOutbound} from '../project-recovery-budget';
import {SourceFailure} from '../project-source';
import type {PeerSyncStore,StoredCredential,SyncSite} from '../sync-store';
import {checkStatus,identifier,invalid,read} from './source-http';

// Azure DevOps Server 2020 serves REST 6.0; Azure DevOps Services and Server 2022 still accept it.
export const azureVersions={stable:'6.0',comments:'6.0-preview.3',states:'6.0-preview.1',process:'6.0-preview.1'} as const;
const requestTimeout=10_000;
const pageBytes=8*1024*1024;
const measuredBytes=100*1024*1024;
const projectShape=z.object({id:z.string().uuid(),name:identifier});

// A rejected personal access token gets a sign-in page (203 or a redirect) instead of 401.
function checkReply(reply:Pick<OutboundResponse,'status'|'headers'>,hasCursor=false) {
  if (reply.status===203 || reply.status>=300 && reply.status<400) throw new SourceFailure('authorization');
  checkStatus(reply,hasCursor);
}

export class AzureDevOpsClient {
  private readonly outbound;
  private readonly baseUrl:string;
  private readonly projectNames=new Map<string,string>();

  private constructor(store:PeerSyncStore,site:SyncSite,private readonly authorization:string,private readonly signal:AbortSignal) {
    this.outbound=sourceOutbound(store.db.pool);
    this.baseUrl=site.baseUrl.replace(/\/+$/u,'');
  }

  static connect(store:PeerSyncStore,site:SyncSite,credential:StoredCredential|undefined,signal:AbortSignal) {
    if (site.provider!=='azure-devops') throw new SourceFailure('unavailable');
    if (credential?.kind!=='token' || credential.email || credential.cloudId) throw new SourceFailure('authorization');
    return new AzureDevOpsClient(store,site,'Basic '+Buffer.from(':'+credential.token).toString('base64'),signal);
  }

  get origin() {return new URL(this.baseUrl).origin;}
  get base() {return this.baseUrl;}

  url(project:string|null,path:string,params:Record<string,string>={},version:string=azureVersions.stable) {
    const query=new URLSearchParams({...params,'api-version':version});
    return this.baseUrl+(project===null?'':'/'+encodeURIComponent(project))+'/_apis/'+path+'?'+query;
  }

  private options(extra:OutboundOptions):OutboundOptions {
    this.signal.throwIfAborted();
    return {...extra,headers:{...extra.headers,authorization:this.authorization,accept:'application/json'},maxRedirects:0,
      signal:AbortSignal.any([this.signal,AbortSignal.timeout(requestTimeout)])};
  }

  private async send(url:string,body?:unknown) {
    return this.outbound.request(url,this.options({maxResponseBytes:pageBytes,...body!==undefined && {method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify(body)}}));
  }

  private parsed({body}:Pick<OutboundResponse,'body'>):unknown {
    try {return JSON.parse(body.toString('utf8')) as unknown;}
    catch {throw invalid();}
  }

  async json(url:string,{body,hasCursor=false}:{body?:unknown;hasCursor?:boolean}={}):Promise<unknown> {
    const reply=await this.send(url,body);
    checkReply(reply,hasCursor);
    return this.parsed(reply);
  }

  // Missing and inaccessible resources are both absent for the caller.
  async optional(url:string):Promise<unknown> {
    const reply=await this.send(url);
    if ([403,404,410].includes(reply.status)) return undefined;
    checkReply(reply);
    return this.parsed(reply);
  }

  // https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/work-items/update?view=azure-devops-rest-6.0 takes a JSON Patch
  // document. A valid token without the vso.work_write scope or the area permission gets 403.
  async patch(url:string,operations:unknown[]) {
    const reply=await this.outbound.request(url,this.options({maxResponseBytes:pageBytes,method:'PATCH',
      headers:{'content-type':'application/json-patch+json'},body:JSON.stringify(operations)}));
    if (reply.status===403) throw new SourceFailure('write-denied');
    if (reply.status===409 || reply.status===412) throw new SourceFailure('retry');
    checkReply(reply);
    // The write has happened, whatever its reply says.
    try {return this.parsed(reply);}
    catch {return undefined;}
  }

  // The size of a file the API describes nowhere: from the reply headers, or by reading a reply that has no Content-Length.
  async measure(url:string) {
    const reply=await this.outbound.request(url,{headers:{authorization:this.authorization},maxRedirects:3,captureBytes:1,
      signal:AbortSignal.any([this.signal,AbortSignal.timeout(requestTimeout)])});
    checkReply(reply);
    const length=reply.headers['content-length'];
    if (length && /^\d{1,15}$/u.test(length)) return Number(length);
    let size=0;
    try {for await (const chunk of await this.download(url,measuredBytes)) size+=Buffer.byteLength(chunk as Buffer);}
    catch (error) {
      if (error instanceof ApiError && (error.getResponse() as {error:{code:string}}).error.code==='OUTBOUND_SIZE') throw invalid();
      throw error;
    }
    return size;
  }

  async download(url:string,maxResponseBytes:number) {
    this.signal.throwIfAborted();
    // The outbound deadline covers the whole stream; the page timeout would cut large files.
    const reply=await this.outbound.download(url,{headers:{authorization:this.authorization},signal:this.signal,maxRedirects:3,maxResponseBytes});
    checkReply(reply);
    if (!reply.stream) throw invalid();
    return reply.stream;
  }

  // Work item IDs are unique in the collection. Membership is checked against the project's current name.
  async projectName(projectId:string) {
    const known=this.projectNames.get(projectId);
    if (known) return known;
    const project=read(projectShape,await this.json(this.url(null,'projects/'+encodeURIComponent(projectId))));
    if (project.id.toLowerCase()!==projectId.toLowerCase()) throw invalid();
    this.projectNames.set(projectId,project.name);
    return project.name;
  }
}
