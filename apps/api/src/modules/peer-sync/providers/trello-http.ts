import {replyJson} from './writeback-text';
import {z} from 'zod';
import {sourceOutbound} from '../project-recovery-budget';
import type {OutboundOptions,OutboundResponse} from '../../../core/outbound';
import {SourceFailure} from '../project-source';
import type {PeerSyncStore,StoredCredential,SyncSite} from '../sync-store';
import {checkStatus,invalid,read} from './source-http';

export {invalid,read};
export const trelloId=z.string().regex(/^[0-9a-f]{24}$/u);
export const trelloTime=z.string().max(48).refine(value=>Number.isFinite(Date.parse(value)));
const secret=/^[A-Za-z0-9]{1,8192}$/u;
const requestTimeout=10_000;
const rateWindow=10_000;

// https://developer.atlassian.com/cloud/trello/guides/rest-api/rate-limits/ sends no Retry-After; the window headers bound the wait.
export function trelloStatus(reply:Pick<OutboundResponse,'status'|'headers'>,hasCursor=false) {
  if (reply.status===429 && reply.headers['retry-after']===undefined) {
    const windows=['x-rate-limit-api-token-interval-ms','x-rate-limit-api-key-interval-ms','x-rate-limit-member-interval-ms']
      .map(name=>Number(reply.headers[name])).filter(ms=>Number.isSafeInteger(ms) && ms>0);
    throw new SourceFailure('retry',windows.length?Math.max(...windows):rateWindow);
  }
  checkStatus(reply,hasCursor);
}

// The creation time of a Trello object is the timestamp part of its Mongo ObjectId.
export function createdAt(id:string) {
  return new Date(Number.parseInt(read(trelloId,id).slice(0,8),16)*1000).toISOString();
}

export class TrelloClient {
  private readonly outbound;
  readonly api:string;

  private constructor(store:PeerSyncStore,readonly site:SyncSite,private readonly token:string,private readonly authorization:string,
    private readonly signal:AbortSignal) {
    this.outbound=sourceOutbound(store.db.pool);
    this.api=site.baseUrl+'/1';
  }

  // https://developer.atlassian.com/cloud/trello/guides/rest-api/authorization/ keeps the key and token out of URLs.
  static connect(store:PeerSyncStore,site:SyncSite,credential:StoredCredential|undefined,signal:AbortSignal) {
    if (site.provider!=='trello') throw new SourceFailure('unavailable');
    if (credential?.kind!=='token' || !credential.apiKey || !secret.test(credential.apiKey) || !secret.test(credential.token))
      throw new SourceFailure('authorization');
    return new TrelloClient(store,site,credential.token,'OAuth oauth_consumer_key="'+credential.apiKey+'", oauth_token="'+credential.token+'"',signal);
  }

  private options(options:OutboundOptions):OutboundOptions {
    this.signal.throwIfAborted();
    return {...options,headers:{authorization:this.authorization,accept:'application/json',...options.headers},maxRedirects:0,
      signal:AbortSignal.any([this.signal,AbortSignal.timeout(requestTimeout)])};
  }

  reply(path:string) {
    return this.outbound.request(this.api+path,this.options({maxResponseBytes:16*1024*1024}));
  }

  async json(path:string,hasCursor=false) {
    const reply=await this.reply(path);
    trelloStatus(reply,hasCursor);
    try {return JSON.parse(reply.body.toString('utf8')) as unknown;}
    catch {throw invalid();}
  }

  // https://developer.atlassian.com/cloud/trello/rest/api-group-tokens/ names the token in the path; the request stays on the Trello origin.
  tokenPermissions() {
    return this.json('/tokens/'+this.token+query({fields:'idMember,permissions'}));
  }

  // Trello answers 401 both for a revoked token and for a write the token may not make. A readable board tells them apart.
  async write(board:string,path:string,body:Record<string,unknown>):Promise<unknown> {
    const reply=await this.outbound.request(this.api+path,this.options({method:'PUT',headers:{'content-type':'application/json'},
      body:JSON.stringify(body),maxResponseBytes:16*1024*1024}));
    if (reply.status===401 || reply.status===403) {
      const probe=await this.reply('/boards/'+read(trelloId,board)+query({fields:'id'}));
      if (probe.status===200) throw new SourceFailure('write-denied');
      trelloStatus(probe);
    }
    trelloStatus(reply);
    return replyJson(reply.body);
  }

  async download(path:string,maxResponseBytes:number) {
    const reply=await this.outbound.download(this.api+path,{...this.options({}),maxRedirects:3,maxResponseBytes});
    trelloStatus(reply);
    if (!reply.stream) throw invalid();
    return reply.stream;
  }
}

export function query(values:Record<string,string>) {
  return '?'+new URLSearchParams(values).toString();
}
