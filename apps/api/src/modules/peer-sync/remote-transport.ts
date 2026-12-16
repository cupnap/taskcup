import {z} from 'zod';
import {siteOutbound,type OutboundOptions} from '../../core/outbound';
import {readPeerIssueCredential} from '../oauth';
import {JiraOAuth,PeerAuthenticationError} from './jira-oauth';
import {CutoverConflict,cutoverConflictCode} from './legacy-exports';
import {RemoteConflict,RemoteRejected,RemoteUnavailable} from './remote-responses';
import type {Config,PeerSyncStore,StoredCredential,SyncSite} from './sync-store';

const requestTimeout=10_000;

export class PeerTransport {
  private readonly outbound;
  readonly taskcup:boolean;
  readonly cloud:boolean;
  readonly api:string;
  private clock?:{remote:number;local:number};

  private constructor(
    readonly site:SyncSite,store:PeerSyncStore,private readonly authorization:string,
    private readonly signal:AbortSignal,private readonly check:()=>Promise<void>,cloudOrigin:string,readonly cloudId?:string,
    private readonly recheckCredential?:()=>Promise<void>,readonly readSprintCatalogue=true,readonly readEstimateConfiguration=true,
  ) {
    this.outbound=siteOutbound(store.db.pool);
    this.taskcup=site.provider==='taskcup';
    this.cloud=site.provider==='jira-cloud';
    const base=cloudId?cloudOrigin+'/ex/jira/'+encodeURIComponent(cloudId):site.baseUrl;
    this.api=base+(this.taskcup?'/api':this.cloud?'/rest/api/3':'/rest/api/2');
  }

  static async connect(store:PeerSyncStore,oauth:JiraOAuth,site:SyncSite,config:Config,credential:StoredCredential|undefined,
    signal:AbortSignal,check:()=>Promise<void>) {
    if (!credential) throw new PeerAuthenticationError();
    const cloudOrigin=oauth.cloudOrigin('api');
    if (credential.kind==='token') {
      const authorization=credential.email ? 'Basic '+Buffer.from(credential.email+':'+credential.token).toString('base64')
        : 'Bearer '+credential.token;
      return new PeerTransport(site,store,authorization,signal,check,cloudOrigin,credential.cloudId);
    }
    if (credential.kind==='taskcup-oauth') {
      const peerId=site.oauthPeerId;
      const read=()=>peerId?readPeerIssueCredential(store.db.pool,store.secrets,peerId,credential.ownerId):undefined;
      const token=await read();
      if (!token) throw new PeerAuthenticationError();
      return new PeerTransport(site,store,'Bearer '+token,signal,check,cloudOrigin,undefined,async()=>{
        if (await read()!==token) throw new PeerAuthenticationError();
      });
    }
    const grant=await oauth.access(site,config,credential,signal);
    return new PeerTransport(site,store,'Bearer '+grant.access,signal,check,cloudOrigin,grant.cloudId,()=>oauth.assertOwner(grant.ownerId),grant.readSprintCatalogue===true,grant.readEstimateConfiguration===true);
  }

  private async options(options:OutboundOptions) {
    this.signal.throwIfAborted();
    if (options.method && options.method!=='GET') await this.check();
    await this.recheckCredential?.();
    return {...options,
      headers:{authorization:this.authorization,...this.taskcup&&{'x-taskcup-request':'1'},...options.headers},
      maxRedirects:0,signal:AbortSignal.any([this.signal,AbortSignal.timeout(requestTimeout)])};
  }

  async readPage(path:string) {
    return this.outbound.request(this.api+path,await this.options({maxResponseBytes:8*1024*1024}));
  }

  async readAgilePage(path:string) {
    return this.outbound.request(this.api.replace(/\/rest\/api\/3$/u,'/rest/agile/1.0')+path,
      await this.options({maxResponseBytes:8*1024*1024}));
  }

  async readPostPage(path:'/comment/list?expand=properties'|'/changelog/bulkfetch'|'/issue/bulkfetch',body:unknown) {
    return this.outbound.request(this.api+path,await this.options({...this.write('POST',body),maxResponseBytes:8*1024*1024}));
  }

  async readHeaders(path:string) {
    return this.outbound.request(this.api+path,await this.options({captureBytes:1}));
  }

  async readStream(path:string,maxResponseBytes:number) {
    return this.outbound.download(this.api+path,{...await this.options({}),maxRedirects:3,maxResponseBytes});
  }

  async request(url:string,options:OutboundOptions={},missingOkay=false) {
    const reply=await this.outbound.request(url,await this.options(options));
    const served=Date.parse(String(reply.headers.date??''));
    if (Number.isFinite(served)) this.clock={remote:served,local:Date.now()};
    if (reply.status===401 || reply.status===403) throw new PeerAuthenticationError(reply.status===401);
    if (reply.status===404 || reply.status===410) {
      if (missingOkay) return reply;
      throw new RemoteUnavailable();
    }
    if (reply.status===409 || reply.status===412) {
      if (this.taskcup && reply.status===409) {
        let detail:unknown;
        try {detail=JSON.parse(reply.body.toString('utf8'));} catch { /* Older peers may return plain text. */ }
        if (z.object({error:z.object({code:z.literal(cutoverConflictCode)})}).safeParse(detail).success) throw new CutoverConflict();
      }
      throw new RemoteConflict();
    }
    if (reply.status===429 || reply.status>=500) throw Error('Peer temporarily unavailable');
    if (reply.status<200 || reply.status>=300) throw new RemoteRejected('Peer rejected the request',reply.status);
    return reply;
  }

  async json(path:string,options?:OutboundOptions) {
    const response=await this.request(this.api+path,options);
    if (!response.body.length) return null;
    try {return JSON.parse(response.body.toString('utf8')) as unknown;}
    catch {throw new RemoteRejected('Peer returned unreadable JSON');}
  }

  write(method:OutboundOptions['method'],body:unknown):OutboundOptions {
    return {method,headers:{'content-type':'application/json'},body:JSON.stringify(body)};
  }

  // How long ago a peer timestamp was, measured by the peer's own clock (its Date header), so that two
  // servers whose clocks disagree still compare which edit is more recent.
  // The Date header has one-second resolution: an offset within it counts as agreeing clocks, a larger one
  // is taken at the middle of its second.
  age(time:number) {
    const offset=this.clock?this.clock.remote-this.clock.local:0;
    const skew=offset>-1500 && offset<=500?0:offset+500;
    return Date.now()+skew-time;
  }
}
