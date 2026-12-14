import {Controller,Delete,Get,Header,HttpCode,Inject,Module,Patch,Post,Req,Res} from '@nestjs/common';
import type {Response} from 'express';
import {z} from 'zod';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {idSchema,pageResultSchema,searchPageSchema} from '@taskcup/shared';
import {AccessService,ApiError,Database,parse,Require,SessionOnly,UnscopedParams,type ActorRequest,type Transaction} from '../../core';
import {FixedReadQuota} from '../../core/api-admission';
import {byName,queryPage} from '../../core/pagination';
import {requireOutgoingDomain} from '../../core/outbound-policy';
import {ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {accountSessionProof} from '../sessions';
import {SecretsModule,SecretStore} from '../secrets';
import {issuer} from './store';
import {callbackUri,clientSecret,linkInfo,linkSecret,missingPeer,peerColumns,peerEdit,peerInfo,peerInput,readPeer,schedule,
  type GrantBundle,type Peer} from './peer-state';
import {PeerWorker} from './peer-worker';

const empty=z.object({}).strict().optional();
const opaque=z.string().min(1).max(2048).regex(/^[\x21-\x7e]+$/);
const callback=z.object({code:opaque.optional(),error:opaque.optional(),iss:z.string().max(2048),state:z.string().regex(/^[\w-]{43}$/)});
const denied=()=>new ApiError(400,'OAUTH_PEER_CALLBACK','Peer callback is invalid or expired');
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
async function live(tx:Transaction,req:ActorRequest) {
  if(!await accountSessionProof(tx.client,req.actor))throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
}

@Controller('admin/oauth/peers')
@SessionOnly() @Require('oauth.manage')
class PeerAdmin {
  constructor(@Inject(Database) private readonly db:Database,@Inject(SecretStore) private readonly secrets:SecretStore,
    @Inject(AccessService) private readonly access:AccessService) {}

  private async authorized(tx:Transaction,req:ActorRequest) {
    await live(tx,req);
    if(!await this.access.can(req.actor,'oauth.manage',{},tx.client))throw new ApiError(403,'FORBIDDEN','Permission denied');
    await this.access.requireAdminVerification(req.actor,{client:tx.client});
  }

  @Get() @ApiResponse(pageResultSchema(peerInfo))
  list(@ApiQuery(searchPageSchema) input:unknown) {
    const page=parse(searchPageSchema,input);
    return queryPage<Peer>(this.db,{sql:`SELECT ${peerColumns},$1::text AS "redirectUri" FROM oauth_peers p
      WHERE p.deleted_at IS NULL AND ($2::text IS NULL OR strpos(lower(p.name),lower($2))>0)`,values:[callbackUri(),page.q]},page,byName);
  }

  @Post() @ApiResponse(peerInfo)
  create(@Req() req:ActorRequest,@ApiBody(peerInput) body:unknown) {
    const data=parse(peerInput,body);
    return this.db.transaction(async tx=>{
      await this.authorized(tx,req);
      await requireOutgoingDomain(tx.client,new URL(data.origin));
      const id=randomUUID();
      await tx.client.query('INSERT INTO oauth_peers(id,name,origin,client_id,scopes) VALUES($1,$2,$3,$4,$5)',
        [id,data.name,data.origin,data.clientId,data.scopes]);
      if(data.secret)await this.secrets.put(tx.client,clientSecret(id),data.secret);
      tx.publish({type:'oauth.policy.changed',payload:{}});
      return readPeer(tx.client,id);
    });
  }

  @Patch(':id') @UnscopedParams('id') @ApiResponse(peerInfo)
  edit(@Req() req:ActorRequest,@ApiParam('id',idSchema) input:string,@ApiBody(peerEdit) body:unknown) {
    const id=parse(idSchema,input),data=parse(peerEdit,body);
    return this.db.transaction(async tx=>{
      await this.authorized(tx,req);
      const old=await readPeer(tx.client,id,true);
      if(data.clientId && data.clientId!==old.clientId && old.secretConfigured && data.secret===undefined)
        throw new ApiError(400,'INVALID_INPUT','Choose the new client credential');
      if(data.enabled===false || data.clientId && data.clientId!==old.clientId || data.secret!==undefined ||
         data.scopes && JSON.stringify(data.scopes)!==JSON.stringify(old.scopes))
        await tx.client.query('UPDATE oauth_peer_links SET invalidated=true WHERE peer_id=$1 AND NOT invalidated',[id]);
      if(data.secret===null)await this.secrets.remove(tx.client,clientSecret(id));
      if(data.secret)await this.secrets.put(tx.client,clientSecret(id),data.secret);
      await tx.client.query(`UPDATE oauth_peers SET name=coalesce($2,name),client_id=coalesce($3,client_id),
        enabled=coalesce($4,enabled),scopes=coalesce($5,scopes) WHERE id=$1`,[id,data.name,data.clientId,data.enabled,data.scopes]);
      tx.publish({type:'oauth.policy.changed',payload:{}});
      return readPeer(tx.client,id);
    });
  }

  @Delete(':id') @UnscopedParams('id') @HttpCode(204)
  remove(@Req() req:ActorRequest,@ApiParam('id',idSchema) input:string) {
    const id=parse(idSchema,input);
    return this.db.transaction(async tx=>{
      await this.authorized(tx,req);
      await readPeer(tx.client,id,true);
      await tx.client.query('UPDATE oauth_peers SET enabled=false,deleted_at=now() WHERE id=$1',[id]);
      await tx.client.query('UPDATE oauth_peer_links SET invalidated=true WHERE peer_id=$1 AND NOT invalidated',[id]);
      await this.secrets.remove(tx.client,clientSecret(id));
      tx.publish({type:'oauth.policy.changed',payload:{}});
    });
  }
}

@Require('oauth.self') @SessionOnly()
@Controller('profile/oauth/peers')
class PeerProfile {
  constructor(@Inject(Database) private readonly db:Database,@Inject(SecretStore) private readonly secrets:SecretStore) {}

  @Get() @ApiResponse(pageResultSchema(linkInfo))
  list(@Req() req:ActorRequest,@ApiQuery(searchPageSchema) input:unknown) {
    const page=parse(searchPageSchema,input);
    return queryPage(this.db,{sql:`SELECT p.id,p.name,p.origin,p.scopes,CASE WHEN l.id IS NULL THEN 'disconnected'
      WHEN l.phase='connected' AND l.expires_at<=now() THEN CASE WHEN l.can_refresh THEN 'pending' ELSE 'error' END
      WHEN l.phase='authorize' AND l.state_deadline<=now() THEN 'error'
      WHEN l.phase IN ('connected','error') THEN l.phase ELSE 'pending' END AS status,
      CASE WHEN l.phase='connected' AND l.expires_at>now() THEN l.resources ELSE '[]'::jsonb END AS resources
      FROM oauth_peers p LEFT JOIN oauth_peer_links l ON l.peer_id=p.id AND l.user_id=$1 AND NOT l.invalidated
      WHERE p.enabled AND p.deleted_at IS NULL AND ($2::text IS NULL OR strpos(lower(p.name),lower($2))>0)`,
      values:[req.actor.id,page.q]},page,byName);
  }

  @Post(':id/connect') @UnscopedParams('id') @Header('Cache-Control','no-store') @ApiResponse(z.object({url:z.string()}))
  connect(@Req() req:ActorRequest,@ApiParam('id',idSchema) input:string,@ApiBody(empty) body:unknown) {
    parse(empty,body);
    const id=parse(idSchema,input);
    return this.db.transaction(async tx=>{
      await live(tx,req);
      const peer=await readPeer(tx.client,id);
      if(!peer.enabled)throw missingPeer();
      await requireOutgoingDomain(tx.client,new URL(peer.origin));
      // Repeated starts replace the pending state for this user, including across sessions.
      await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['peer-connect:'+id+':'+req.actor.id]);
      await tx.client.query('UPDATE oauth_peer_links SET invalidated=true WHERE peer_id=$1 AND user_id=$2 AND NOT invalidated',[id,req.actor.id]);
      const linkId=randomUUID(),state=randomBytes(32).toString('base64url'),verifier=randomBytes(48).toString('base64url');
      const secret=await this.secrets.read(tx.client,clientSecret(id));
      const bundle:GrantBundle={origin:peer.origin,clientId:peer.clientId,scopes:peer.scopes,verifier,...secret&&{secret}};
      await this.secrets.put(tx.client,linkSecret(linkId),JSON.stringify(bundle));
      await tx.client.query(`INSERT INTO oauth_peer_links(id,user_id,peer_id,phase,state_hash,state_deadline,session_id)
        VALUES($1,$2,$3,'authorize',$4,statement_timestamp()+interval '5 minutes',$5)`,[linkId,req.actor.id,id,digest(state),req.actor.sessionId]);
      const url=new URL('/api/oauth/authorize',peer.origin);
      url.search=new URLSearchParams({client_id:peer.clientId,redirect_uri:callbackUri(),scope:peer.scopes.join(' '),
        response_type:'code',state,code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')}).toString();
      return {url:url.href};
    });
  }

  @Post(':id/refresh') @UnscopedParams('id') @HttpCode(204)
  refresh(@Req() req:ActorRequest,@ApiParam('id',idSchema) input:string,@ApiBody(empty) body:unknown) {
    parse(empty,body);
    return this.change(req,parse(idSchema,input),false);
  }

  @Delete(':id') @UnscopedParams('id') @HttpCode(204)
  disconnect(@Req() req:ActorRequest,@ApiParam('id',idSchema) input:string) {
    return this.change(req,parse(idSchema,input),true);
  }

  private change(req:ActorRequest,peerId:string,disconnect:boolean) {
    return this.db.transaction(async tx=>{
      await live(tx,req);
      const {rows:[link]}=await tx.client.query<{id:string;phase:string;can_refresh:boolean}>(`SELECT id,phase,can_refresh FROM oauth_peer_links
        WHERE peer_id=$1 AND user_id=$2 AND NOT invalidated FOR UPDATE`,[peerId,req.actor.id]);
      if(!link)throw missingPeer();
      if(disconnect)return schedule(tx,link.id,'revoke');
      if(!['connected','error'].includes(link.phase))throw new ApiError(409,'OAUTH_PEER_PENDING','Connection is busy');
      const {rows:[usable]}=await tx.client.query('SELECT FROM oauth_peer_links WHERE id=$1 AND expires_at>now()',[link.id]);
      if(!link.can_refresh && !usable)throw new ApiError(409,'OAUTH_PEER_EXPIRED','Reconnect this peer');
      return schedule(tx,link.id,link.can_refresh?'refresh':'resources');
    });
  }
}

@Require('oauth.self') @SessionOnly()
@Controller('oauth/peers')
class PeerCallback {
  constructor(@Inject(Database) private readonly db:Database,@Inject(SecretStore) private readonly secrets:SecretStore) {}

  @Get('callback') @Header('Cache-Control','no-store') @ApiResponse(z.void())
  @FixedReadQuota('OAuth callback redirect without a data body')
  async returnToProfile(@Req() req:ActorRequest,@ApiQuery(callback) input:unknown,@Res() res:Response) {
    const reply=parse(callback,input);
    if(!!reply.error===!!reply.code)throw denied();
    const peer=await this.db.transaction(async tx=>{
      await live(tx,req);
      const {rows:[row]}=await tx.client.query<{id:string;peer_id:string}>(`SELECT l.id,l.peer_id FROM oauth_peer_links l
        JOIN oauth_peers p ON p.id=l.peer_id WHERE l.state_hash=$1 AND l.user_id=$2 AND l.session_id=$3 AND l.phase='authorize'
        AND NOT l.invalidated AND l.state_deadline>now() AND p.enabled AND p.origin=$4 FOR UPDATE OF l FOR SHARE OF p`,
        [digest(reply.state),req.actor.id,req.actor.sessionId,reply.iss]);
      if(!row)throw denied();
      if(reply.error) {
        await tx.client.query("UPDATE oauth_peer_links SET phase='error',state_hash=NULL WHERE id=$1",[row.id]);
        await this.secrets.remove(tx.client,linkSecret(row.id));
      } else {
        const ref=linkSecret(row.id);
        const bundle=JSON.parse((await this.secrets.read(tx.client,ref))!) as GrantBundle;
        await this.secrets.put(tx.client,ref,JSON.stringify({...bundle,code:reply.code}));
        await schedule(tx,row.id,'exchange');
      }
      return row.peer_id;
    });
    res.redirect(303,new URL('/profile/oauth?section=peers&peer='+peer,issuer()).href);
  }
}

@Module({imports:[SecretsModule],controllers:[PeerAdmin,PeerProfile,PeerCallback],providers:[PeerWorker]})
export class PeerModule {}
