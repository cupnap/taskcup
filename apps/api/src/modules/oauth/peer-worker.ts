import {grantableOauthScopes,taskcupPipeline,  taskcupNumber } from '@taskcup/shared';
import {Inject,Injectable,type OnModuleInit,type OnModuleDestroy,type OnApplicationBootstrap} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {PoolClient} from 'pg';
import {Database,EventBus,type Transaction} from '../../core';
import {siteOutbound,type OutboundOptions} from '../../core/outbound';
import {SecretStore} from '../secrets';
import {callbackUri,linkSecret,resource,schedule,type GrantBundle,type Phase} from './peer-state';

type Work={linkId:string;runId:string};
type Link={id:string;phase:Phase;peer_id:string;user_id:string|null;attempts:number;invalidated:boolean;run_id:string};
const oauthToken=z.string().min(1).max(8192).regex(/^[a-zA-Z0-9._~+/=-]+$/);
const tokenPair=z.object({access_token:oauthToken,refresh_token:oauthToken.optional(),
  token_type:taskcupPipeline(z.string().toLowerCase().pipe(z.literal('bearer'))),expires_in:taskcupNumber().int().positive().max(31_536_000),
  scope:z.string().min(1).max(512).optional()});
const resourceList=z.array(resource).max(100);
class PeerFailure extends Error {
  constructor(readonly retry:boolean){super('Peer operation failed');}
}
const retryLimit=5;

@Injectable()
export class PeerWorker implements OnModuleInit,OnModuleDestroy,OnApplicationBootstrap {
  private unsubscribe?:()=>void;
  private timer?:NodeJS.Timeout;
  private sweep?:Promise<void>;
  private stopped=false;

  constructor(@Inject(Database) private readonly db:Database,@Inject(EventBus) private readonly events:EventBus,
    @Inject(SecretStore) private readonly secrets:SecretStore) {}

  onModuleInit() {
    this.unsubscribe=this.events.subscribe(async(event,signal)=>{
      if(event.type==='oauth.peer.job') await this.deliver(event.payload,signal);
    },{mode:'durable',name:'oauth.peer-links',fromBeginning:true,maxAttempts:retryLimit+2,types:['oauth.peer.job']});
  }
  onApplicationBootstrap() {this.next(1000);}
  async onModuleDestroy() {
    this.stopped=true;
    clearTimeout(this.timer);
    this.unsubscribe?.();
    await this.sweep;
  }
  private next(delay:number) {
    if(this.stopped)return;
    this.timer=setTimeout(()=>{
      this.sweep=this.reconcile().then(count=>this.next(count===100?100:15_000),()=>this.next(15_000));
    },delay);
    this.timer.unref();
  }

  private async reconcile() {
    return this.db.transaction(async tx=>{
      const {rows}=await tx.client.query<{id:string;invalid:boolean;can_refresh:boolean;phase:Phase}>(`
        SELECT id,invalidated OR user_id IS NULL AS invalid,can_refresh,phase FROM oauth_peer_links
        WHERE phase<>'revoke' AND (invalidated OR user_id IS NULL OR phase='authorize' AND state_deadline<=now()
          OR phase='connected' AND expires_at<=now()+CASE WHEN can_refresh THEN interval '15 seconds' ELSE interval '0' END)
        ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED`);
      for(const row of rows){
        if(row.invalid)await schedule(tx,row.id,'revoke');
        else if(row.phase==='connected' && row.can_refresh)await schedule(tx,row.id,'refresh');
        else {
          await tx.client.query("UPDATE oauth_peer_links SET phase='error',resources='[]',state_hash=NULL,state_deadline=NULL WHERE id=$1",[row.id]);
          if(row.phase==='authorize')await this.secrets.remove(tx.client,linkSecret(row.id));
        }
      }
      return rows.length;
    });
  }

  private async lock(client:PoolClient,work:Work) {
    const {rows:[row]}=await client.query<Link>(`SELECT id,peer_id,user_id,invalidated,phase,attempts,run_id
      FROM oauth_peer_links WHERE id=$1 AND run_id=$2 AND phase IN ('exchange','resources','refresh','revoke')
        AND (phase='revoke' OR (NOT invalidated AND user_id IS NOT NULL)) FOR UPDATE`,[work.linkId,work.runId]);
    return row;
  }

  private async deliver(work:Work,signal:AbortSignal) {
    const source=await this.db.transaction(async tx=>{
      const row=await this.lock(tx.client,work);
      if(!row)return;
      const stored=await this.secrets.read(tx.client,linkSecret(row.id));
      if(!stored) {
        if(row.phase==='revoke') await tx.client.query('DELETE FROM oauth_peer_links WHERE id=$1',[row.id]);
        else await tx.client.query("UPDATE oauth_peer_links SET phase='error' WHERE id=$1",[row.id]);
        return;
      }
      await tx.client.query('UPDATE oauth_peer_links SET attempts=attempts+1 WHERE id=$1',[row.id]);
      return {row,bundle:JSON.parse(stored) as GrantBundle};
    });
    if(!source)return;
    const {row,bundle}=source;
    try {
      if(row.phase==='resources')await this.discover(work,bundle,signal);
      else if(row.phase==='revoke')await this.revoke(work,bundle,signal);
      else await this.exchange(work,row,bundle,signal);
    } catch(error) {
      if(!(error instanceof PeerFailure))throw error;
      if(error.retry && row.attempts+1<retryLimit)throw error;
      await this.db.transaction(async tx=>{
        const current=await this.lock(tx.client,work);
        if(!current)return;
        if(current.phase==='revoke')await tx.client.query('DELETE FROM oauth_peer_links WHERE id=$1',[current.id]);
        else {
          await tx.client.query("UPDATE oauth_peer_links SET phase='error',resources='[]' WHERE id=$1",[current.id]);
          if(current.phase==='exchange')await this.secrets.remove(tx.client,linkSecret(current.id));
        }
      });
    }
  }

  private async request(bundle:GrantBundle,path:string,options:OutboundOptions,signal:AbortSignal) {
    // No network call holds an application transaction. The durable outbox owns cross-replica delivery and replay.
    const budget=AbortSignal.any([signal,AbortSignal.timeout(4000)]);
    const reply=await siteOutbound(this.db.pool).request(bundle.origin+'/api/oauth/'+path,{...options,
      signal:budget,maxRedirects:0}).catch(()=>{throw new PeerFailure(true);});
    if(reply.status<200 || reply.status>=300)throw new PeerFailure(reply.status>=500 || reply.status===429);
    if(path==='revoke')return undefined;
    if(!/^application\/json(?:\s*;|$)/i.test(reply.headers['content-type']??''))throw new PeerFailure(false);
    try {return JSON.parse(reply.body.toString('utf8')) as unknown;}
    catch {throw new PeerFailure(false);}
  }

  private form(bundle:GrantBundle,params:Record<string,string>):OutboundOptions {
    const form=new URLSearchParams(params);
    const headers:Record<string,string>={'content-type':'application/x-www-form-urlencoded'};
    if(bundle.secret) {
      // application/x-www-form-urlencoded encodes client credentials in HTTP Basic.
      const encoded=new URLSearchParams([['',bundle.secret]]).toString().slice(1);
      headers.authorization='Basic '+Buffer.from(bundle.clientId+':'+encoded).toString('base64');
    } else form.set('client_id',bundle.clientId);
    return {method:'POST',headers,body:form.toString()};
  }

  private async exchange(work:Work,row:Link,bundle:GrantBundle,signal:AbortSignal) {
    const exchange=row.phase==='exchange';
    if(exchange?(!bundle.code || !bundle.verifier):!bundle.refresh)throw new PeerFailure(false);
    const grant=exchange?this.form(bundle,{grant_type:'authorization_code',code:bundle.code!,code_verifier:bundle.verifier!,redirect_uri:callbackUri()}):
      this.form(bundle,{grant_type:'refresh_token',refresh_token:bundle.refresh!});
    const parsed=tokenPair.safeParse(await this.request(bundle,'token',grant,signal));
    if(!parsed.success)throw new PeerFailure(false);
    const pair=parsed.data;
    const granted=pair.scope?.split(' ') ?? bundle.granted ?? bundle.scopes;
    // The person may have replaced project:admin with narrower scopes on the other site.
    const accepted=grantableOauthScopes(bundle.granted ?? bundle.scopes);
    if(!granted.every(s=>accepted.includes(s)) ||
      pair.refresh_token && !granted.includes('offline_access') || !exchange && !pair.refresh_token)throw new PeerFailure(false);
    const {code:_code,verifier:_verifier,...rest}=bundle;
    const next:GrantBundle={...rest,granted,access:pair.access_token,refresh:pair.refresh_token};
    await this.db.transaction(async tx=>{
      if(!await this.lock(tx.client,work)) {
        // The response crossed a disconnect or a client edit. Revoke the newly returned credentials independently.
        await this.orphan(tx,row,next);
        return;
      }
      await this.secrets.put(tx.client,linkSecret(row.id),JSON.stringify(next));
      await tx.client.query("UPDATE oauth_peer_links SET expires_at=now()+$2*interval '1 second',can_refresh=$3 WHERE id=$1",
        [row.id,pair.expires_in,!!pair.refresh_token]);
      await schedule(tx,row.id,'resources');
    });
  }

  private async orphan(tx:Transaction,row:Link,bundle:GrantBundle) {
    const id=randomUUID();
    await tx.client.query("INSERT INTO oauth_peer_links(id,peer_id,phase,invalidated) VALUES($1,$2,'revoke',true)",[id,row.peer_id]);
    await this.secrets.put(tx.client,linkSecret(id),JSON.stringify(bundle));
    await schedule(tx,id,'revoke');
  }

  private async discover(work:Work,bundle:GrantBundle,signal:AbortSignal) {
    if(!bundle.access)throw new PeerFailure(false);
    const parsed=resourceList.safeParse(await this.request(bundle,'accessible-resources',{headers:{authorization:'Bearer '+bundle.access}},signal));
    if(!parsed.success || parsed.data.some(r=>r.url!==bundle.origin || !r.scopes.every(s=>bundle.granted?.includes(s))))
      throw new PeerFailure(false);
    await this.db.transaction(async tx=>{
      if(await this.lock(tx.client,work))
        await tx.client.query("UPDATE oauth_peer_links SET phase='connected',resources=$2 WHERE id=$1",
          [work.linkId,JSON.stringify(parsed.data)]);
    });
  }

  private async revoke(work:Work,bundle:GrantBundle,signal:AbortSignal) {
    const token=bundle.refresh ?? bundle.access;
    if(token)await this.request(bundle,'revoke',this.form(bundle,{token}),signal);
    await this.db.transaction(async tx=>{
      if(await this.lock(tx.client,work))await tx.client.query('DELETE FROM oauth_peer_links WHERE id=$1',[work.linkId]);
    });
  }
}
