import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {pluginSigningKey} from '../../../apps/api/src/core/plugin-signing.ts';
import {verifyContext} from '../../../examples/plugins/issue-comments/context.ts';
import {figmaCopy} from './copy.ts';
import {decodeFigmaEvent,designFromUrl} from './protocol.ts';
import {figmaSearchStatuses,type FigmaStore,type Install,type Notification} from './store.ts';

export const manifestKey='figma';
const remoteLinkEvent='issue-extras.remote-link.changed';
const externalLinkEvent='links.changed';
const syncPath='/plugins/queues/design-sync';
const precomputation='/plugins/query-functions/design-status/precomputation';
const queryIssueLimit=20_000;
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const issueKey=/^[A-Z][A-Z0-9_]{1,254}-[1-9][0-9]{0,9}$/;
const pluginToken=/^trk_[A-Za-z0-9_-]{43}$/;
const base64urlSecret=/^[A-Za-z0-9_-]{43}$/;
const lifecycleEvents=new Set(['installed','updated','enabled','disabled','uninstalled']);
export type ObjectValue=Record<string,unknown>;
export const object=(value:unknown):ObjectValue|null=>value && typeof value==='object' && !Array.isArray(value) ? value as ObjectValue : null;
const matches=(value:unknown,pattern:RegExp):value is string=>typeof value==='string' && pattern.test(value);

export type TaskcupResponse={status:number;body:unknown};
export type TaskcupRequester=(path:string,method:'GET'|'POST'|'PUT'|'DELETE',body?:ObjectValue,token?:string)=>Promise<TaskcupResponse>;

function authentic(raw:Buffer,signature:string,secret:string,purpose:'lifecycle'|'webhook'|'runtime',now:number) {
  const [stamp,...macs]=signature.split(',');
  if (!stamp || !/^t=[0-9]{1,12}$/.test(stamp) || Math.abs(now/1000-Number(stamp.slice(2)))>300) return false;
  const expected=createHmac('sha256',pluginSigningKey(secret,purpose)).update(stamp.slice(2)+'.').update(raw).digest();
  return macs.some(mac=>/^v1=[a-f0-9]{64}$/.test(mac) && timingSafeEqual(Buffer.from(mac.slice(3),'hex'),expected));
}

function parseIssueLinks(payload:ObjectValue) {
  if (payload.version!==1 || (payload.event!==remoteLinkEvent && payload.event!==externalLinkEvent) || !matches(payload.id,uuid) || typeof payload.time!=='string' ||
    !Array.isArray(payload.objects) || payload.objects.length>1000) return null;
  const time=Date.parse(payload.time);
  if (!Number.isFinite(time)) return null;
  const links=[];
  for (const value of payload.objects) {
    const row=object(value);
    if (row?.kind==='external-page' && payload.event===externalLinkEvent) continue;
    const entries=payload.event===externalLinkEvent ? row?.externalLinks : row?.remoteLinks;
    if (!row || row.kind!=='issue' || !matches(row.id,uuid) || !matches(row.projectId,uuid) || !matches(row.key,issueKey) ||
      !Array.isArray(entries) || entries.length>100) return null;
    for (const item of entries) {
      const link=object(item);
      if (!link || !matches(link.id,uuid) || !['created','updated','deleted'].includes(link.operation as string)) return null;
      links.push({issue:row.id,project:row.projectId,key:row.key,id:link.id,operation:link.operation,time});
    }
  }
  return links;
}

function designFromTaskcup(value:unknown) {
  const link=object(value);
  if (object(link?.application)?.type!==manifestKey) return null;
  const design=designFromUrl(object(link?.object)?.url);
  return design && link?.globalId===design.globalId ? design : null;
}

export class FigmaIntegration {
  private readonly store:FigmaStore;
  private readonly requestTaskcup:TaskcupRequester;
  private readonly serviceOrigin:string;
  private readonly passcode:string;
  private readonly clock:()=>number;
  private readonly language:string;

  constructor(store:FigmaStore,requestTaskcup:TaskcupRequester,serviceOrigin:string,passcode:string,clock=Date.now,language='en') {
    this.store=store;
    this.requestTaskcup=requestTaskcup;
    this.serviceOrigin=serviceOrigin;
    this.passcode=passcode;
    this.clock=clock;
    this.language=language;
  }

  async lifecycle(path:string,payload:ObjectValue,raw:Buffer,signature:string,proof:string) {
    const {installationId,id,event,key,baseUrl,sharedSecret,apiToken}=payload;
    if (!matches(installationId,uuid) || !matches(id,uuid) || key!==manifestKey || baseUrl!==this.serviceOrigin ||
      typeof event!=='string' || !lifecycleEvents.has(event) || path!=='/lifecycle/'+event ||
      ((event==='installed'||event==='updated') && !matches(apiToken,pluginToken)) ||
      (event==='installed' ? !matches(sharedSecret,base64urlSecret) : sharedSecret!==undefined)) return 400;
    let existing=this.store.getInstall(installationId);
    if (!existing && event==='uninstalled') return 204;
    const secret=existing?.secret ?? (event==='installed'?sharedSecret:undefined);
    if (typeof secret!=='string' || !authentic(raw,signature,secret,'lifecycle',this.clock())) return 401;
    if (!existing) {
      if (!/^\d{1,12}\.[a-f0-9]{64}$/.test(proof)) return 401;
      const answer=await this.requestTaskcup('/plugins/verify-install','POST',{
        digest:createHash('sha256').update(raw).digest('hex'),proof,
      });
      if (answer.status!==204) return answer.status>=500 ? 503 : 401;
      existing=this.store.getInstall(installationId);
      if (existing && existing.secret!==secret) return 401;
      if (!existing && this.store.removedRecently(installationId,this.clock())) return 409;
    }
    if (this.store.receipt(installationId,id)) return 204;
    if (event==='installed' && existing) return 409;
    this.store.lifecycle({installationId,id,event,apiToken:typeof apiToken==='string'?apiToken:undefined},secret,this.clock());
    return 204;
  }

  async taskcupEvent(payload:ObjectValue,raw:Buffer,signature:string) {
    const install=this.store.enabledInstalls().find(item=>authentic(raw,signature,item.secret,'webhook',this.clock()));
    if (!install) return 401;
    if (payload.event==='webhook.test') return 204;
    const links=parseIssueLinks(payload);
    if (!links) return 400;
    for (const link of links) {
      if (link.operation==='deleted') {this.store.forget(install.id,link.id);continue;}
      const external=payload.event===externalLinkEvent;
      const result=await this.requestTaskcup('/issues/'+link.key+(external?'/external-links/':'/remote-links/')+link.id,
        'GET',undefined,install.token);
      if (result.status===404) {this.store.forget(install.id,link.id);continue;}
      if (result.status!==200) return 503;
      const row=object(result.body);
      const design=external ? row?.kind==='design' && designFromUrl(row.url) : designFromTaskcup(row);
      if (design) this.store.observe(install.id,link.id,link.issue,link.key,link.project,design,link.time);
      else this.store.forget(install.id,link.id);
    }
    if (links.length) await this.enqueueSync(install,payload.id as string);
    return 204;
  }

  private async enqueueSync(install:Install,requestId?:string) {
    const result=await this.requestTaskcup(syncPath,'POST',{payload:{},requestId},install.token);
    if (![202,401,403,404].includes(result.status)) throw Error('Taskcup plugin queue unavailable');
    return result.status===202;
  }

  async figmaEvent(payload:ObjectValue) {
    const parsed=decodeFigmaEvent(payload,this.passcode);
    if (!parsed) return 400;
    if (parsed.kind==='ping') return 200;
    if (parsed.time>this.clock()+300000) return 400;
    const updated=this.store.updated(parsed,this.clock());
    const results=await Promise.allSettled(updated.map(async ({install:id,requestId})=>{
      const install=this.store.getInstall(id);
      if (install?.enabled && await this.enqueueSync(install,requestId)) this.store.confirmSync(id,requestId);
    }));
    return results.some(result=>result.status==='rejected')?503:200;
  }

  async synchronize(payload:ObjectValue,raw:Buffer,signature:string) {
    if (!matches(payload.installationId,uuid) || !matches(payload.id,uuid) ||
      !((payload.kind==='queues' && payload.key==='design-sync') ||
        (payload.kind==='scheduled' && payload.key==='design-sync-recovery'))) return 404;
    const install=this.store.getInstall(payload.installationId);
    if (!install?.enabled || !authentic(raw,signature,install.secret,'runtime',this.clock())) return 404;
    const watermark=this.store.syncWatermark(install.id);
    await this.deliverNotifications(install.id);
    if (await this.publishSearch(install)) this.store.confirmSyncedThrough(install.id,watermark);
    if (this.store.pending(this.clock(),install.id).length) await this.enqueueSync(install);
    return 204;
  }

  private async publishSearch(install:Install) {
    const current=await this.requestTaskcup(precomputation+'?limit=100','GET',undefined,install.token);
    if ([401,403,404].includes(current.status)) return false;
    const items=object(current.body)?.items;
    if (current.status!==200 || !Array.isArray(items)) throw Error('Taskcup plugin query cache unavailable');
    const revisions=new Map<string,string>();
    for (const item of items) {
      const entry=object(item);
      const args=entry?.arguments;
      if (Array.isArray(args) && args.length===1 && typeof args[0]==='string' && typeof entry?.revision==='string')
        revisions.set(args[0],entry.revision);
    }
    for (const status of figmaSearchStatuses) {
      const issueIds=this.store.queryIssues(install.id,status);
      const expectedRevision=revisions.get(status);
      const input={arguments:[status],expectedRevision};
      const exceedsLimit=issueIds.length>queryIssueLimit;
      const result=exceedsLimit ? {limitExceeded:true,issueIds:issueIds.slice(0,queryIssueLimit+1)} : {issueIds};
      let response=await this.requestTaskcup(precomputation,'PUT',{...input,...result},install.token);
      // Older Taskcup servers accept the marker without the IDs used to check reader visibility.
      if (exceedsLimit && response.status===400)
        response=await this.requestTaskcup(precomputation,'PUT',{...input,limitExceeded:true},install.token);
      if ([401,403,404].includes(response.status)) return false;
      if (response.status!==204) throw Error('Taskcup plugin query cache update failed');
    }
    return true;
  }

  designState(rawToken:string,payload:ObjectValue) {
    if (!/^Bearer [A-Za-z0-9_.-]{1,4096}$/.test(rawToken)) return null;
    const token=rawToken.slice(7);
    let claims:ObjectValue|null;
    try {claims=object(JSON.parse(Buffer.from(token.split('.')[1]??'','base64url').toString('utf8')));} catch {return null;}
    if (!claims || !matches(claims.installationId,uuid) || !matches(claims.issueId,uuid) || claims.kind!=='bridge' ||
      (claims.slot!=='issue.panel' && claims.slot!=='issue.designs') || claims.operation!=='designs.state' || !matches(claims.projectId,uuid) ||
      Object.keys(payload).length!==0) return null;
    const install=this.store.getInstall(claims.installationId);
    if (!install?.enabled || !verifyContext(token,install.secret,manifestKey,install.id,Math.floor(this.clock()/1000))) return null;
    return {items:this.store.status(install.id,claims.issueId,claims.projectId)};
  }

  async deliverNotifications(install?:string) {
    const jobs=this.store.pending(this.clock(),install);
    await Promise.all(jobs.map(job=>this.deliver(job)));
  }

  private async deliver(job:Notification) {
    try {
      const install=this.store.getInstall(job.install);
      const link=this.store.notificationIsCurrent(job);
      if (!install?.enabled || !link) {this.store.done(job);return;}
      const current=await this.requestTaskcup('/issues/'+job.issueKey+'/remote-links/'+link,'GET',undefined,install.token);
      const remote=object(current.body);
      const design=designFromTaskcup(remote) ?? designFromUrl(object(remote?.object)?.url);
      if ([401,403,404].includes(current.status) || (current.status===200 && design?.fileKey!==job.fileKey)) {
        this.store.done(job);return;
      }
      if (current.status!==200) {this.store.retry(job,this.clock());return;}
      const path='/issues/'+job.issueKey+'/comments';
      const title=figmaCopy(this.language).notification;
      const timestamp=new Date(job.time).toISOString();
      const designUrl='https://www.figma.com/design/'+job.fileKey;
      const body=title+'\n\n'+timestamp+' · '+designUrl;
      if (job.posting && await this.alreadyPosted(path,[title,timestamp,designUrl],job.receivedAt,install)) {this.store.done(job);return;}
      if (!this.store.notificationIsCurrent(job) || !this.store.markPosting(job)) {this.store.done(job);return;}
      const result=await this.requestTaskcup(path,'POST',{body},install.token);
      if ([201,403,404].includes(result.status)) this.store.done(job);
      else this.store.retry(job,this.clock());
    } catch {this.store.retry(job,this.clock());}
  }

  private async alreadyPosted(path:string,markers:string[],receivedAt:number,install:Install) {
    let cursor:string|undefined;
    do {
      const response=await this.requestTaskcup(path+'?limit=20'+(cursor?'&cursor='+encodeURIComponent(cursor):''),'GET',undefined,install.token);
      if (response.status===403 || response.status===404) return true;
      const page=object(response.body);
      if (response.status!==200 || !Array.isArray(page?.items)) throw Error('Comment list unavailable');
      for (const value of page.items) {
        const comment=object(value);
        const text=comment?.body;
        if (typeof text==='string' && markers.every(marker=>text.includes(marker))) return true;
        if (typeof comment?.createdAt==='string' && Date.parse(comment.createdAt)<receivedAt-60000) return false;
      }
      cursor=typeof page.nextCursor==='string' ? page.nextCursor : undefined;
    } while (cursor);
    return false;
  }
}
