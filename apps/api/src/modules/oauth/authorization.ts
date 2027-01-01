import {Controller,Get,Header,HttpCode,Inject,Post,Req,Res} from '@nestjs/common';
import {createHmac,timingSafeEqual} from 'node:crypto';
import type {Request,Response} from 'express';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {grantableOauthScopes,oauthApiScopes,oauthScopes,type Actor} from '@taskcup/shared';
import {AccessService,ApiError,Database,Public,Require,SessionOnly,parse,tokenHash,type ActorRequest,type Transaction} from '../../core';
import {ApiQuery,ApiResponse,ApiBody} from '../../core/api-schema';
import {mcpResource,resourceIndicator} from '../../core/oauth-resources';
import {lockRegistrationPolicy,trustsClient,trustsDestination,type ClientDestinations} from '../../core/mcp-registration';
import {clientAddress} from '../../core/client-address';
import {clientFamily} from '../../core/audit';
import {clusterSigningKey} from '../../core/pagination';
import {accountSessionProof} from '../sessions';
import {requireTokenVerification} from '../mail';
import {identityScopes,mcpScopes,unverifiedScopes} from './management-schemas';
import {ClientDocuments,documentError} from './client-documents';
import {clientIdentifier,clientMatch,isDocumentId,matchesRedirect} from './client-identifier';
import {consentActivity} from './activity';
import {credential,issuer,consentGrant,lockConsent,removedScopes} from './store';

const text=z.string().min(1).max(2048).refine(value=>Array.from(value).every(c=>c.charCodeAt(0)>=32 && c.charCodeAt(0)!==127));
const authorization=z.object({
  client_id:clientIdentifier,redirect_uri:text,response_type:z.literal('code'),
  scope:z.string().min(1).max(512),response_mode:z.literal('query').optional(),state:text.optional(),nonce:text.optional(),
  code_challenge:z.string().regex(/^[A-Za-z0-9_-]{43}$/),code_challenge_method:z.literal('S256'),
  prompt:z.enum(['none','login','consent']).optional(),
  resource:resourceIndicator.optional(),max_age:z.string().regex(/^\d{1,9}$/).optional(),
});
const destination=authorization.pick({redirect_uri:true,client_id:true,state:true}).strip();
type Destination=z.output<typeof destination>;
const review=authorization.extend({interaction:z.string().regex(/^\d{13}\.[0-9a-f]{64}$/).optional()});
const ticket=z.string().regex(/^tov_[A-Za-z0-9_-]{43}$/);
const decision=review.extend({allow:z.boolean(),review_token:ticket.optional()});
const narrowed=review.extend({review_token:ticket,
  scopes:z.array(z.enum(oauthScopes)).min(1).max(oauthScopes.length).refine(items=>new Set(items).size===items.length)
    .describe('Scopes the person keeps. A requested project:admin can be replaced with narrower project scopes.')});
type Params=z.output<typeof review>;
const info=z.object({anonymousRegistration:z.boolean(),unverified:z.boolean(),name:z.string(),scopes:z.array(z.string()),redirect_uri:z.string(),review_token:z.string(),resource:z.string().optional(),
  clientHost:z.string().optional().describe('Host that publishes the metadata document of the client')});
const missing=()=>new ApiError(404,'NOT_FOUND','Application not found');
const invalid=()=>new ApiError(400,'INVALID_INPUT','Invalid authorization request');
// A field of the other consent route would change the decision, so it is refused instead of being dropped.
function rejectField(input:unknown,field:string) {
  if (input!==null && typeof input==='object' && field in input) throw invalid();
}
const loginRequired=()=>new ApiError(403,'OAUTH_LOGIN_REQUIRED','Sign in again to continue');
function callback(p:Destination,params:Record<string,string>) {
  const url=new URL(p.redirect_uri);
  url.searchParams.set('iss',issuer());
  if (p.state!==undefined) url.searchParams.set('state',p.state);
  for (const [key,value] of Object.entries(params)) url.searchParams.set(key,value);
  return url.href;
}
function requestHash(p:Params) {
  const {interaction:_interaction,...rest}=p;
  return tokenHash(JSON.stringify(Object.entries(rest).sort(([a],[b])=>a.localeCompare(b))));
}

@Controller('oauth')
export class Authorization {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(ClientDocuments) private readonly documents:ClientDocuments) {}

  private async registered(client:PoolClient,p:Destination,actor?:Actor) {
    const {rows:[app]}=await client.query<ClientDestinations & {id:string;name:string;scopes:string[];anonymous_registration:boolean;unverified:boolean;allowed:boolean}>(`
      SELECT c.id,c.name,c.client_uri,c.metadata_url,c.redirect_uris,c.scopes,c.owner_id IS NULL AS anonymous_registration,
        c.owner_id IS NULL AND NOT c.approved AS unverified,oauth_client_allowed(c,policy) AS allowed FROM oauth_clients c CROSS JOIN oauth_policy policy
      WHERE ${clientMatch(p.client_id)} AND c.service_account_id IS NULL
        AND (c.metadata_url IS NULL OR c.metadata_valid_until>statement_timestamp()) AND (c.owner_id IS NULL OR c.distributed OR c.owner_id=$2::uuid)
      FOR SHARE OF c,policy`,[p.client_id,actor?.id ?? null]);
    if (!app?.allowed || (app.metadata_url!==null && !await this.documents.supported(client))) return;
    const policy=app.anonymous_registration?await lockRegistrationPolicy(client):undefined;
    if (policy && !trustsClient(app,policy)) return;
    const matches=(uri:string)=>app.metadata_url===null?uri===p.redirect_uri:matchesRedirect(uri,p.redirect_uri);
    if (!app.redirect_uris.some(matches)) throw invalid();
    if (policy && !trustsDestination(p.redirect_uri,policy)) return;
    return app;
  }

  private requestedScopes(p:Params,app:{scopes:string[];unverified:boolean;anonymous_registration:boolean}) {
    const requested=p.scope.split(' ');
    const grantable=grantableOauthScopes(app.scopes);
    // An anonymous client copies its request from server metadata, which also lists scopes it cannot hold.
    // Leave only those out (RFC 6749, section 3.3): consent and the token response name the scopes that remain.
    const scopes=app.anonymous_registration?requested.filter(s=>grantable.includes(s) || !(mcpScopes.includes(s) || identityScopes.includes(s))):requested;
    if (scopes.some(s=>!grantable.includes(s)) || scopes.length!==new Set(scopes).size) return;
    const permitted=app.unverified?unverifiedScopes(scopes):scopes;
    return permitted.length?permitted:undefined;
  }

  private keptScopes(requested:string[],kept:string[]|undefined) {
    if (!kept) return requested;
    const grantable=grantableOauthScopes(requested);
    const opensApi=(scopes:string[])=>scopes.some(scope=>oauthApiScopes.some(api=>api===scope));
    if (kept.some(scope=>!grantable.includes(scope)) || (opensApi(requested) && !opensApi(kept))) throw invalid();
    return kept;
  }

  private async load(client:PoolClient,p:Params,actor:Actor) {
    const app=await this.registered(client,p,actor);
    if (!app) throw isDocumentId(p.client_id)?documentError():missing();
    if (app.anonymous_registration && p.resource!==mcpResource()) throw invalid();
    const scopes=this.requestedScopes(p,app);
    if (!scopes) throw invalid();
    return {id:app.id,details:{anonymousRegistration:app.anonymous_registration,unverified:app.unverified,name:app.name,scopes,
      redirect_uri:p.redirect_uri,resource:p.resource,...(app.metadata_url && {clientHost:new URL(app.metadata_url).host})}};
  }

  @Public() @Get('authorize') @HttpCode(303) @Header('Cache-Control','no-store') @ApiResponse(z.void())
  async start(@ApiQuery(authorization) input:unknown,@Req() req:Request,@Res() res:Response) {
    const target=parse(destination,input);
    const parsed=authorization.safeParse(input);
    const actor=await this.access.authenticate(req.get('cookie'));
    const described=isDocumentId(target.client_id);
    if (described) await this.describe(target.client_id,req);
    const url=await this.db.transaction(async tx=>{
      const app=await this.registered(tx.client,target,actor??undefined);
      // Private and unknown clients get the same local login screen until a user signs in.
      // The consent page also explains a metadata document that could not be loaded.
      if (!app && ((actor && !described) || !parsed.success || parsed.data.prompt==='none')) throw missing();
      if (!parsed.success) {
        if (parsed.error.issues.some(issue=>issue.path[0]==='resource')) return callback(target,{error:'invalid_target'});
        const unsupported=parsed.error.issues.some(issue=>issue.path[0]==='response_type' && issue.code==='invalid_value');
        return callback(target,{error:unsupported?'unsupported_response_type':'invalid_request'});
      }
      const p=parsed.data;
      if (app?.anonymous_registration && p.resource!==mcpResource()) return callback(p,{error:'invalid_target'});
      const scopes=app && this.requestedScopes(p,app);
      if (app && !scopes) return callback(p,{error:'invalid_scope'});
      if (p.prompt==='none') {
        if (!actor) return callback(p,{error:'login_required'});
        // The document can change after consent, so a person confirms every new connection.
        if (described) return callback(p,{error:'consent_required'});
        await lockConsent(tx.client,app!.id,actor.id);
        const {rows:[grant]}=await tx.client.query<{id:string}>(`SELECT g.id FROM oauth_live_grants live
          JOIN oauth_grants g ON g.id=live.id WHERE live.client_id=$1 AND live.user_id=$2 AND $3::text[] <@ live.scopes
          AND g.resource IS NOT DISTINCT FROM $4 AND g.revoked_at IS NULL FOR SHARE OF g`,[app!.id,actor.id,scopes!,p.resource??null]);
        if (!grant || scopes!.includes('offline_access')) return callback(p,{error:'consent_required'});
        try {
          return await this.approve(tx,p,app!.id,actor,scopes!,{existingGrant:grant.id});
        } catch(error) {
          if (error instanceof ApiError && error.getStatus()<500) return callback(p,{error:'interaction_required'});
          throw error;
        }
      }
      const url=new URL('/oauth/consent',issuer());
      for (const [key,value] of Object.entries(p)) url.searchParams.set(key,value);
      if (p.prompt==='login' || p.max_age==='0') {
        const started=String(Date.now());
        url.searchParams.set('interaction',started+'.'+(await this.interactionMac(tx.client,p,started)).toString('hex'));
      }
      return url.href;
    });
    res.redirect(303,url);
  }

  private async describe(id:string,req:Request) {
    try {
      await this.documents.refresh(id,{ip:await clientAddress(req),userAgent:clientFamily(req.get('user-agent'))});
    } catch(error) {
      if (!(error instanceof ApiError) || error.getStatus()>=500) throw error;
    }
  }

  // Sign the start time before redirecting. The anonymous authorization endpoint
  // can request a fresh login without allocating a database row for every visit.
  private async interactionMac(client:PoolClient,p:Params,stamp:string) {
    const key=await clusterSigningKey(this.db,client);
    return createHmac('sha256',key).update(JSON.stringify(['taskcup.oauth.login.v1',stamp,requestHash(p)])).digest();
  }

  private async authTime(client:PoolClient,p:Params,actor:Actor) {
    const fresh=p.prompt==='login' || p.max_age==='0';
    let started:number|null=null;
    if (fresh) {
      const [stamp,mac]=p.interaction?.split('.')??[];
      if (!stamp || !mac || !timingSafeEqual(Buffer.from(mac,'hex'),await this.interactionMac(client,p,stamp))
          || Math.abs(Date.now()-Number(stamp))>600_000) throw invalid();
      started=Number(stamp);
    }
    const {rows:[session]}=await client.query<{created_at:Date}>(`SELECT s.created_at FROM sessions s
      WHERE s.id=$1 AND s.user_id=$2 AND account_session_live(s)
        AND ($3::float8 IS NULL OR s.created_at>=to_timestamp($3/1000))
        AND ($4::int IS NULL OR s.created_at + $4*interval '1 second'>=statement_timestamp())`,
      [actor.sessionId,actor.id,started,fresh?null:p.max_age??null]);
    if (!session) throw loginRequired();
    return session.created_at;
  }

  @Require('oauth.self') @SessionOnly() @Get('consent') @Header('Cache-Control','no-store') @ApiResponse(info)
  inspect(@ApiQuery(review) input:unknown,@Req() req:ActorRequest) {
    const p=parse(review,input);
    return this.db.transaction(async ({client})=>{
      const {details:result}=await this.load(client,p,req.actor);
      await this.authTime(client,p,req.actor);
      const ticket=credential('tov');
      await client.query(`INSERT INTO oauth_reviews(token_hash,session_id,request_hash) VALUES($1,$2,$3)`,
        [tokenHash(ticket),req.actor.sessionId,this.reviewHash(p,result)]);
      return {...result,review_token:ticket};
    });
  }

  // The scopes are those shown to the person: the ones a client may hold can change while the page is open.
  private reviewHash(p:Params,{name,unverified,scopes}:{name:string;unverified:boolean;scopes:string[]}) {
    const reviewed=[requestHash(p),p.interaction??null,name,scopes];
    if(unverified) reviewed.push('unverified');
    return tokenHash(JSON.stringify(reviewed));
  }

  @Require('oauth.self') @SessionOnly() @Post('consent') @HttpCode(200) @Header('Cache-Control','no-store')
  @ApiResponse(z.object({url:z.string()}))
  decide(@ApiBody(decision) input:unknown,@Req() req:ActorRequest) {
    rejectField(input,'scopes');
    const {allow,...p}=parse(decision,input);
    return this.answer(p,req.actor,allow);
  }

  // A separate route: a replica of the previous release has no such route and fails instead of granting the whole request.
  @Require('oauth.self') @SessionOnly() @Post('consent/narrowed') @HttpCode(200) @Header('Cache-Control','no-store')
  @ApiResponse(z.object({url:z.string()}))
  narrow(@ApiBody(narrowed) input:unknown,@Req() req:ActorRequest) {
    rejectField(input,'allow');
    const {scopes,...p}=parse(narrowed,input);
    return this.answer(p,req.actor,true,scopes);
  }

  private answer({review_token,...p}:Omit<z.output<typeof decision>,'allow'>,actor:Actor,allow:boolean,kept?:string[]) {
    return this.db.transaction(async tx=>{
      const {id,details:{scopes:requested,name,unverified}}=await this.load(tx.client,p,actor);
      consentActivity({id,name},allow);
      if (!allow) return {url:callback(p,{error:'access_denied'})};
      const scopes=this.keptScopes(requested,kept);
      const accepted=await tx.client.query(`DELETE FROM oauth_reviews WHERE token_hash=$1 AND session_id=$2
        AND request_hash=$3 AND expires_at>statement_timestamp()`,
        [tokenHash(review_token??''),actor.sessionId,this.reviewHash(p,{name,unverified,scopes:requested})]);
      if (!accepted.rowCount) throw new ApiError(409,'OAUTH_REVIEW_EXPIRED','Review the application permissions again');
      return {url:await this.approve(tx,p,id,actor,scopes,{removed:removedScopes(requested,scopes)})};
    });
  }

  private async approve(tx:Transaction,p:Params,clientId:string,actor:Actor,scopes:string[],
    {existingGrant,removed}:{existingGrant?:string;removed?:string[]}) {
    const {client}=tx;
    const {rows:[user]}=await client.query<{permitted:boolean}>(`SELECT sso_personal_tokens_allowed(id) AS permitted
      FROM users WHERE id=$1 AND active AND NOT service_account FOR SHARE`,[actor.id]);
    if (!user?.permitted || !await accountSessionProof(client,actor))
      throw new ApiError(403,'FORBIDDEN','Delegated access is unavailable');
    if (scopes.includes('system:admin') && !await this.access.can(actor,'oauth.manage',{},client)) throw invalid();
    if (actor.sysadmin) await this.access.requireAdminVerification(actor,{client});
    await requireTokenVerification(client,actor);
    const authTime=await this.authTime(client,p,actor);
    const grant=existingGrant ?? await consentGrant(client,clientId,actor.id,scopes,p.resource,removed);
    const {rows:[family]}=await client.query<{id:string}>('INSERT INTO oauth_families(grant_id,scopes) VALUES($1,$2) RETURNING id',[grant,scopes]);
    const code=credential('toc');
    await client.query(`INSERT INTO oauth_codes(code_hash,family_id,redirect_uri,challenge,nonce,auth_time)
      VALUES($1,$2,$3,$4,$5,$6)`,[tokenHash(code),family!.id,p.redirect_uri,p.code_challenge,p.nonce??null,authTime]);
    if (!existingGrant) tx.publish({type:'oauth.grant.changed',payload:{clientId,userId:actor.id}});
    return callback(p,{code});
  }
}
