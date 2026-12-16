import {Inject,Injectable,type OnModuleInit} from '@nestjs/common';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {taskcupPipeline, taskcupNumber,urlCheck,idSchema,type Actor} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError,wakeWorkOnCommit,type Transaction} from '../../core';
import {siteOutbound,type OutboundOptions} from '../../core/outbound';
import {admittedAccount} from '../../core/selectable-people';
import {type EcosystemJob} from '../ecosystem-jobs';
import {peerSyncWork} from './schedule';
import {PeerSyncStore,notFound,oauthPendingSecret,syncSecret,type Config,type OAuthGrant,type StoredCredential,type SyncSite} from './sync-store';

const jobKind='peer-sync.oauth';
const accessToken=z.string().min(1).max(8192).regex(/^[A-Za-z0-9._~+\/=-]+$/);
const tokenResponse=z.object({access_token:accessToken,refresh_token:accessToken.optional(),
  token_type:taskcupPipeline(z.string().toLowerCase().pipe(z.literal('bearer'))),expires_in:taskcupNumber().int().positive().max(31_536_000)});
const resources=z.array(z.object({id:idSchema,url:z.string().check(urlCheck),scopes:z.array(z.string())})).max(200);
const cloudReadScope='read:jira-work read:project:jira read:board-scope:jira-software read:board-scope.admin:jira-software read:sprint:jira-software';
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const unexpected=()=>new ApiError(409,'PEER_SYNC_AUTHORIZATION','Restart authorization for this connected site.');
type JiraCredential=Extract<StoredCredential,{kind:'jira-oauth'}>;
type Pending={verifier:string;redirectUri:string;code?:string;grant?:OAuthGrant};
type Reply={state:string;code?:string;error?:string};
type Exchange={site:SyncSite;config:Config;credential:JiraCredential;ownerId:string;pending:Pending};

export class PeerAuthenticationError extends Error {
  constructor(readonly siteWide=true) {super();}
}

@Injectable()
export class JiraOAuth implements OnModuleInit {
  constructor(@Inject(PeerSyncStore) private readonly store:PeerSyncStore) {}

  cloudOrigin(kind:'auth'|'api') {return 'https://'+kind+'.atlassian.com';}

  onModuleInit() {
    this.store.jobs.register(jobKind,(job,signal)=>this.exchange(job,signal));
  }

  start(actor:Actor,projectId:string,siteId:string,version:number) {
    return this.store.db.transaction(async tx=>{
      const {client}=tx;
      const site=await this.store.authorize(tx,actor,projectId,siteId);
      const config=await this.store.configuration(client,siteId,true);
      const credential=await this.store.credentials(client,siteId);
      if (!site.available || !config || (!config.enabled && site.provider!=='jira-cloud') || config.version!==version || credential?.kind!=='jira-oauth')
        throw unexpected();
      const state=randomBytes(32).toString('base64url');
      const verifier=randomBytes(48).toString('base64url');
      const redirectUri=await this.store.redirectUri(client);
      const cloud=site.provider==='jira-cloud';
      const url=new URL(cloud?this.cloudOrigin('auth')+'/authorize':site.baseUrl+'/rest/oauth2/latest/authorize');
      const parameters=new URLSearchParams({client_id:credential.clientId,state,redirect_uri:redirectUri,
        response_type:'code',scope:cloud?(cloudReadScope+(config.enabled?' write:jira-work':'')+' offline_access'):'WRITE'});
      if (cloud) {
        parameters.set('audience','api.atlassian.com');
        parameters.set('prompt','consent');
      } else {
        parameters.set('code_challenge_method','S256');
        parameters.set('code_challenge',createHash('sha256').update(verifier).digest('base64url'));
      }
      url.search=parameters.toString();
      await this.store.secrets.put(client,oauthPendingSecret(siteId),JSON.stringify({verifier,redirectUri}));
      await client.query(`UPDATE peer_sync_configurations SET oauth_state_hash=$2,oauth_deadline=now()+interval '10 minutes',
        oauth_user_id=$3,oauth_session_id=$4,oauth_request_id=NULL,authorization_state='pending' WHERE site_id=$1`,
      [siteId,hash(state),actor.id,actor.sessionId]);
      return {url:url.href};
    });
  }

  callback(actor:Actor,reply:Reply) {
    return this.store.db.transaction(async tx=>{
      const {client}=tx;
      const state=hash(reply.state);
      const {rows:[located]}=await client.query<{siteId:string;projectId:string}>(`
        SELECT c.site_id AS "siteId",s.project_id AS "projectId" FROM peer_sync_configurations c JOIN peer_sites s ON s.id=c.site_id
        WHERE c.oauth_state_hash=$1 AND c.oauth_deadline>statement_timestamp() AND c.oauth_user_id=$2 AND c.oauth_session_id=$3`,
      [state,actor.id,actor.sessionId]);
      if (!located) throw notFound();
      const site=await this.store.authorize(tx,actor,located.projectId,located.siteId);
      const {rowCount}=await client.query(`UPDATE peer_sync_configurations SET oauth_state_hash=NULL,oauth_session_id=NULL
        WHERE site_id=$1 AND oauth_state_hash=$2 AND oauth_deadline>statement_timestamp() AND oauth_user_id=$3 AND oauth_session_id=$4`,
      [site.id,state,actor.id,actor.sessionId]);
      if (!site.available || !rowCount) throw notFound();
      if (reply.error) await this.finish(tx,site.id,'required');
      else {
        const pending=await this.getPending(tx,site.id);
        if (!pending || !reply.code) throw unexpected();
        const requestId=randomUUID();
        await this.store.secrets.put(client,oauthPendingSecret(site.id),JSON.stringify({...pending,code:reply.code}));
        await client.query('UPDATE peer_sync_configurations SET oauth_request_id=$2 WHERE site_id=$1',[site.id,requestId]);
        await this.store.jobs.enqueue(tx,site.projectId,jobKind,site.id,requestId);
      }
      return '/projects/'+encodeURIComponent(site.projectId)+'/settings/peer-sites';
    });
  }

  private async getPending(tx:Transaction,siteId:string) {
    const pending=await this.store.secrets.read(tx.client,oauthPendingSecret(siteId));
    return pending ? JSON.parse(pending) as Pending : undefined;
  }

  private async finish(tx:Transaction,siteId:string,authorization:'configured'|'required') {
    await tx.client.query(`UPDATE peer_sync_configurations SET authorization_state=$2,oauth_state_hash=NULL,
      oauth_deadline=NULL,oauth_user_id=NULL,oauth_session_id=NULL,oauth_request_id=NULL,
      authorization_notified=CASE WHEN $2='configured' THEN false ELSE authorization_notified END WHERE site_id=$1`,[siteId,authorization]);
    if (authorization==='configured')
      await tx.client.query(`UPDATE peer_sites SET sync_poll_at=now()+interval '30 seconds',sync_cursor=NULL,
        sync_access_revoked=false WHERE id=$1`,[siteId]);
    await this.store.secrets.remove(tx.client,oauthPendingSecret(siteId));
  }

  private async exchanging(tx:Transaction,job:EcosystemJob):Promise<Exchange|undefined> {
    const {client}=tx;
    const site=await this.store.site(client,job.projectId,job.subjectId,'update').catch((error:unknown)=>{
      if (error instanceof ApiError && error.getStatus()===404) return;
      throw error;
    });
    if (!site?.available) return;
    const config=await this.store.configuration(client,site.id,true);
    if (!config || (!config.enabled && site.provider!=='jira-cloud') || config.authorization!=='pending') return;
    const {rows:[intent]}=await client.query<{ownerId:string}>(`
      SELECT u.id AS "ownerId" FROM peer_sync_configurations c JOIN users u ON u.id=c.oauth_user_id
      WHERE c.site_id=$1 AND c.oauth_request_id=$2 AND ${admittedAccount('u')}`,[site.id,job.requestId]);
    if (!intent) return;
    const credential=await this.store.credentials(client,site.id);
    const pending=await this.getPending(tx,site.id);
    if (credential?.kind!=='jira-oauth' || !pending?.code) return;
    return {site,config,credential,pending,ownerId:intent.ownerId};
  }

  private async exchange(job:EcosystemJob,signal:AbortSignal) {
    const source=await this.store.db.transaction(tx=>this.exchanging(tx,job));
    if (!source) return 'discarded' as const;
    const {site,credential,pending,ownerId}=source;
    try {
      let grant=pending.grant;
      if (!grant) {
        grant=await this.requestGrant(site,credential,ownerId,signal,{grant_type:'authorization_code',
          code:pending.code!,redirect_uri:pending.redirectUri,...site.provider==='jira-data-center'&&{code_verifier:pending.verifier}});
        const stored=await this.store.db.transaction(async tx=>{
          if (!await this.exchanging(tx,job)) return false;
          await this.store.secrets.put(tx.client,oauthPendingSecret(site.id),JSON.stringify({...pending,grant}));
          return true;
        });
        if (!stored) return 'discarded' as const;
      }
      const cloud=site.provider==='jira-cloud'?await this.cloudResource(site,grant,source.config.enabled,signal):{};
      await this.store.db.transaction(async tx=>{
        const current=await this.exchanging(tx,job);
        if (!current) return;
        await this.store.secrets.put(tx.client,syncSecret(site.id),JSON.stringify({...credential,grant:{...grant,...cloud}}));
        await this.finish(tx,site.id,'configured');
        wakeWorkOnCommit(tx.client,peerSyncWork);
        tx.publish({type:'peer-sync.configuration.changed',payload:{projectId:site.projectId,siteId:site.id}});
      });
    } catch (error) {
      if (!(error instanceof PeerAuthenticationError) && job.attempts<8) throw error;
      await this.store.db.transaction(async tx=>{
        if (await this.exchanging(tx,job)) await this.finish(tx,site.id,'required');
      });
      return 'discarded' as const;
    }
  }

  async access(site:SyncSite,config:Config,credential:JiraCredential,signal:AbortSignal) {
    const grant=credential.grant;
    if (!grant || config.authorization!=='configured') throw new PeerAuthenticationError();
    await this.assertOwner(grant.ownerId);
    if (grant.expiresAt>Date.now()+30_000) return grant;
    if (!grant.refresh) throw new PeerAuthenticationError();
    const next=await this.requestGrant(site,credential,grant.ownerId,signal,{
      grant_type:'refresh_token',refresh_token:grant.refresh,
      ...site.provider==='jira-data-center'&&{redirect_uri:await this.store.redirectUri(this.store.db.pool)},
    });
    const rotated={...next,cloudId:grant.cloudId,readSprintCatalogue:grant.readSprintCatalogue,readEstimateConfiguration:grant.readEstimateConfiguration};
    const saved=await this.store.db.transaction(async tx=>{
      await this.store.site(tx.client,site.projectId,site.id,'share');
      const current=await this.store.configuration(tx.client,site.id,true);
      const stored=await this.store.credentials(tx.client,site.id);
      if (current?.authorization!=='configured' || stored?.kind!=='jira-oauth' ||
          stored.clientId!==credential.clientId || stored.clientSecret!==credential.clientSecret ||
          stored.grant?.ownerId!==grant.ownerId || stored.grant.refresh!==grant.refresh ||
          stored.grant.access!==grant.access || stored.grant.expiresAt!==grant.expiresAt) return false;
      await this.store.secrets.put(tx.client,syncSecret(site.id),JSON.stringify({...stored,grant:rotated}));
      return true;
    });
    if (!saved) throw new PeerAuthenticationError();
    return rotated;
  }

  async assertOwner(ownerId:string) {
    const {rowCount}=await this.store.db.pool.query(`SELECT 1 FROM users u WHERE u.id=$1 AND ${admittedAccount('u')}`,[ownerId]);
    if (!rowCount) throw new PeerAuthenticationError();
  }

  private async json(url:string,options:OutboundOptions,signal:AbortSignal) {
    const reply=await siteOutbound(this.store.db.pool).request(url,{...options,signal});
    if (reply.status===429 || reply.status>=500) throw Error('Jira authorization temporarily unavailable');
    if (reply.status<200 || reply.status>=300) throw new PeerAuthenticationError();
    try {return JSON.parse(reply.body.toString('utf8')) as unknown;}
    catch {throw new PeerAuthenticationError();}
  }

  private async requestGrant(site:SyncSite,credential:JiraCredential,ownerId:string,signal:AbortSignal,parameters:Record<string,string>) {
    const cloud=site.provider==='jira-cloud';
    const data={client_id:credential.clientId,client_secret:credential.clientSecret,...parameters};
    const parsed=tokenResponse.safeParse(await this.json(
      cloud?this.cloudOrigin('auth')+'/oauth/token':site.baseUrl+'/rest/oauth2/latest/token',
      {method:'POST',headers:{'content-type':cloud?'application/json':'application/x-www-form-urlencoded'},
        body:cloud?JSON.stringify(data):new URLSearchParams(data).toString()},signal,
    ));
    if (!parsed.success) throw new PeerAuthenticationError();
    const {access_token:access,refresh_token:refresh,expires_in:seconds}=parsed.data;
    return {access,refresh,ownerId,expiresAt:Date.now()+1000*seconds};
  }

  private async cloudResource(site:SyncSite,grant:OAuthGrant,writeBack:boolean,signal:AbortSignal) {
    const result=resources.safeParse(await this.json(this.cloudOrigin('api')+'/oauth/token/accessible-resources',
      {headers:{authorization:'Bearer '+grant.access}},signal));
    const matches=result.success?result.data.filter(resource=>resource.url.replace(/\/+$/u,'')===site.baseUrl &&
      resource.scopes.includes('read:jira-work') && (!writeBack || resource.scopes.includes('write:jira-work'))):[];
    if (matches.length!==1) throw new PeerAuthenticationError();
    const resource=matches[0]!;
    return {cloudId:resource.id,readSprintCatalogue:['read:project:jira','read:board-scope:jira-software','read:sprint:jira-software']
      .every(scope=>resource.scopes.includes(scope)),readEstimateConfiguration:resource.scopes.includes('read:board-scope.admin:jira-software')};
  }
}
