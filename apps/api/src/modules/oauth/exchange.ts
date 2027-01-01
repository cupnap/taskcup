import {Controller,HttpCode,Inject,Post,Req,Res} from '@nestjs/common';
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import type {Request,Response} from 'express';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {taskcupNumber,grantableOauthScopes,idSchema} from '@taskcup/shared';
import {Database,SignedPublic,tokenHash} from '../../core';
import {ApiSecurity,ApiAdditionalResponse,ApiBody,ApiBodyMediaType,ApiResponse} from '../../core/api-schema';
import {lockRegistrationPolicy,trustsClient,type ClientDestinations} from '../../core/mcp-registration';
import {issuer,resourceIndicator} from '../../core/oauth-resources';
import {clientIdentifier,clientMatch} from './client-identifier';
import {consentGrant,credential,issueAccess} from './store';
import {tokenActivity,type RecordTokenActivity} from './activity';
import {clientAddress} from '../../core/client-address';
import {clientFamily} from '../../core/audit';
import {rotatedPair,refreshOverlapSeconds} from './rotation';
import {OidcKeys} from './oidc';

const short=z.string().min(1).max(2048).refine(value=>Array.from(value).every(c=>c.charCodeAt(0)>=32 && c.charCodeAt(0)!==127));
const authentication=z.object({client_id:clientIdentifier.optional(),client_secret:short.optional()});
const tokenRequest=authentication.extend({
  resource:resourceIndicator.optional(),grant_type:short,code:short.optional(),redirect_uri:short.optional(),
  code_verifier:z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/).optional(),
  refresh_token:short.optional(),scope:z.string().min(1).max(512).optional(),
});
const inspectRequest=authentication.extend({token:short,token_type_hint:short.optional()});
const tokenResponse=z.object({access_token:z.string(),token_type:z.literal('Bearer'),expires_in:taskcupNumber(),scope:z.string(),
  refresh_token:z.string().optional(),id_token:z.string().optional()});
const inspectResponse=z.object({active:z.boolean(),aud:z.string().optional(),scope:z.string().optional(),client_id:idSchema.optional(),sub:idSchema.optional(),
  exp:taskcupNumber().optional(),token_type:z.string().optional()});
type TokenInput=z.output<typeof tokenRequest>;
type App={id:string;name:string;auth_method:string;secret_hash:string|null;scopes:string[];service_account_id:string|null;allowed:boolean};
type Family={resource:string|null;family_id:string;user_id:string;scopes:string[];used_at:Date|null};

type RefreshFamily=Family & {
  client_id:string;client_name:string;rotation_nonce:Buffer|null;rotated_scopes:string[]|null;overlap:boolean;
};

const errorBody=z.object({error:z.string()});
const oauthErrors=()=>ApiAdditionalResponse({status:400,schema:errorBody},{status:401,schema:errorBody});

class OAuthError extends Error {
  constructor(readonly reason:string,readonly status=400) { super(reason); }
}
const invalidClient=()=>new OAuthError('invalid_client',401);
const invalidGrant=()=>new OAuthError('invalid_grant');

function requireBoundResource(requested:string|undefined,stored:string|null) {
  const audience=stored??issuer();
  if ((requested!==undefined && requested!==audience) || !resourceIndicator.safeParse(audience).success)
    throw new OAuthError('invalid_target');
}

function basicPair(raw:string) {
  if (!/^Basic [a-z\d+/]+=*$/i.test(raw) || raw.length>4096) throw invalidClient();
  const pair=Buffer.from(raw.slice(6),'base64').toString();
  const index=pair.indexOf(':');
  if (index<1) throw invalidClient();
  try {
    return [pair.slice(0,index),pair.slice(index+1)].map(x=>decodeURIComponent(x.replaceAll('+',' '))) as [string,string];
  } catch {throw invalidClient();}
}

async function authenticate(client:PoolClient,request:Request,body:z.output<typeof authentication>):Promise<App> {
  const header=request.get('Authorization');
  if (header && (body.client_id || body.client_secret)) throw new OAuthError('invalid_request');
  const [id,secret]=header?basicPair(header):[body.client_id,body.client_secret];
  const method=header?'client_secret_basic':secret?'client_secret_post':'none';
  if (!id || !clientIdentifier.safeParse(id).success) throw invalidClient();
  const {rows:[app]}=await client.query<App & ClientDestinations & {owner_id:string|null}>(`SELECT c.id,c.name,c.owner_id,c.redirect_uris,c.client_uri,c.metadata_url,c.auth_method,c.secret_hash,c.scopes,c.service_account_id,
    oauth_client_allowed(c,p) AS allowed FROM oauth_clients c CROSS JOIN oauth_policy p WHERE ${clientMatch(id)} FOR SHARE OF c,p`,[id]);
  const validSecret=timingSafeEqual(Buffer.from(tokenHash(secret??'')),Buffer.from(app?.secret_hash??'0'.repeat(64)));
  if (!app || app.auth_method!==method || (method!=='none' && !validSecret)) throw invalidClient();
  if (app.owner_id===null && app.allowed) app.allowed=trustsClient(app,await lockRegistrationPolicy(client));
  return app;
}

function subset(requested:string|undefined,allowed:string[]) {
  const scopes=requested===undefined?allowed:requested.split(' ');
  if (!scopes.length || new Set(scopes).size!==scopes.length || !scopes.every(s=>allowed.includes(s))) throw new OAuthError('invalid_scope');
  return scopes;
}

@ApiSecurity({oauthClientBasic:[]},{}) @Controller('oauth')
export class Exchange {
  constructor(@Inject(Database) private readonly db:Database,@Inject(OidcKeys) private readonly keys:OidcKeys) {}

  private async run<B,T>(req:Request,res:Response,schema:z.ZodType<B>,input:unknown,
    operation:(client:PoolClient,app:App,body:B,record:RecordTokenActivity)=>Promise<T|OAuthError>) {
    res.set({'Cache-Control':'no-store',Pragma:'no-cache'});
    try {
      if (!req.is('application/x-www-form-urlencoded') || req.get('cookie')) throw new OAuthError('invalid_request');
      const parsed=schema.safeParse(input);
      if (!parsed.success) throw new OAuthError(parsed.error.issues.some(issue=>issue.path[0]==='resource')?'invalid_target':'invalid_request');
      const source={ip:await clientAddress(req),userAgent:clientFamily(req.get('user-agent'))};
      const result=await this.db.transaction(async tx=>{
        const {client}=tx;
        const app=await authenticate(client,req,parsed.data as z.output<typeof authentication>);
        return operation(client,app,parsed.data,tokenActivity(tx,source,app));
      });
      // A replay commits the family's revocation before reporting invalid_grant.
      if (result instanceof OAuthError) throw result;
      return result;
    } catch(error) {
      if (!(error instanceof OAuthError)) throw error;
      res.status(error.status);
      if (error.status===401) res.set('WWW-Authenticate','Basic realm="Taskcup OAuth"');
      return {error:error.reason};
    }
  }

  @oauthErrors() @SignedPublic() @Post('token') @HttpCode(200) @ApiBodyMediaType('application/x-www-form-urlencoded') @ApiResponse(tokenResponse)
  token(@Req() req:Request,@Res({passthrough:true}) res:Response,@ApiBody(tokenRequest) body:unknown) {
    return this.run(req,res,tokenRequest,body,async (client,app,input,record)=>{
      if (!app.allowed) throw new OAuthError('unauthorized_client');
      switch (input.grant_type) {
        case 'authorization_code':return this.exchangeCode(client,app,input,record);
        case 'refresh_token':return this.refresh(client,app,input,record);
        case 'client_credentials':return this.machineAccess(client,app,input,record);
        default:throw new OAuthError('unsupported_grant_type');
      }
    });
  }

  private async newRefresh(client:PoolClient,family:string,refresh=credential('tor')) {
    await client.query('INSERT INTO oauth_refresh_tokens(token_hash,family_id) VALUES($1,$2)',[tokenHash(refresh),family]);
    return refresh;
  }

  private async retire(client:PoolClient,family:string) {
    await client.query('UPDATE oauth_families SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL',[family]);
    return invalidGrant();
  }

  private async exchangeCode(client:PoolClient,app:App,input:TokenInput,record:RecordTokenActivity) {
    if (!input.code || !input.redirect_uri || !input.code_verifier) throw new OAuthError('invalid_request');
    if (app.service_account_id) throw new OAuthError('unauthorized_client');
    const hash=tokenHash(input.code);
    const challenge=createHash('sha256').update(input.code_verifier).digest('base64url');
    const {rows:[code]}=await client.query<Family & {nonce:string|null;auth_time:Date}>(`SELECT k.family_id,g.user_id,
      bound.resource,f.scopes,k.nonce,k.auth_time,k.used_at FROM oauth_codes k JOIN oauth_families f ON f.id=k.family_id
      JOIN oauth_live_grants g ON g.id=f.grant_id JOIN oauth_grants bound ON bound.id=g.id JOIN users u ON u.id=g.user_id
      WHERE k.code_hash=$1 AND g.client_id=$2 AND k.redirect_uri=$3 AND k.challenge=$4
      AND (k.used_at IS NOT NULL OR k.expires_at>statement_timestamp()) AND u.active AND bound.revoked_at IS NULL
      AND f.revoked_at IS NULL AND f.scopes <@ bound.scopes FOR UPDATE OF f,k FOR SHARE OF u,bound`,
      [hash,app.id,input.redirect_uri,challenge]);
    if (!code) throw invalidGrant();
    requireBoundResource(input.resource,code.resource);
    if (code.used_at) {
      await record('oauthCodeReuseDetected',code.user_id);
      return this.retire(client,code.family_id);
    }
    await client.query('UPDATE oauth_codes SET used_at=now() WHERE code_hash=$1',[hash]);
    const access=await issueAccess(client,code.family_id,code.scopes);
    const refresh=code.scopes.includes('offline_access')?await this.newRefresh(client,code.family_id):undefined;
    const identity=code.scopes.includes('openid')?await this.keys.idToken(client,{userId:code.user_id,
      clientId:app.id,nonce:code.nonce,authTime:code.auth_time,scopes:code.scopes}):undefined;
    await record('oauthCodeIssued',code.user_id);
    return {...access,refresh_token:refresh,id_token:identity};
  }

  private async refresh(client:PoolClient,app:App,input:TokenInput,record:RecordTokenActivity) {
    if (!input.refresh_token) throw new OAuthError('invalid_request');
    const hash=tokenHash(input.refresh_token);
    const {rows:[r]}=await client.query<RefreshFamily>(`SELECT r.family_id,g.user_id,r.used_at,f.scopes,g.client_id,
      c.name AS client_name,r.rotation_nonce,r.rotated_scopes,
      clock_timestamp()<r.used_at+$2::int*interval '1 second' AS overlap,bound.resource
      FROM oauth_refresh_tokens r JOIN oauth_families f ON f.id=r.family_id JOIN oauth_live_grants g ON g.id=f.grant_id
      JOIN oauth_grants bound ON bound.id=g.id JOIN users u ON u.id=g.user_id
      JOIN oauth_clients c ON c.id=g.client_id
      WHERE r.token_hash=$1 AND f.revoked_at IS NULL AND f.scopes <@ bound.scopes
      AND u.active AND bound.revoked_at IS NULL
      AND (r.used_at IS NOT NULL OR r.expires_at>statement_timestamp()) FOR UPDATE OF f,r FOR SHARE OF u,bound`,[hash,refreshOverlapSeconds()]);
    if (!r) throw invalidGrant();
    if (r.used_at && (app.id!==r.client_id || !r.overlap || !r.rotation_nonce || !r.rotated_scopes)) {
      await record('oauthReuseDetected',r.user_id,{id:r.client_id,name:r.client_name});
      return this.retire(client,r.family_id);
    }
    if (app.id!==r.client_id) throw invalidGrant();
    requireBoundResource(input.resource,r.resource);
    if (r.used_at && r.rotation_nonce && r.rotated_scopes) {
      if (input.scope && subset(input.scope,r.rotated_scopes).length!==r.rotated_scopes.length)
        throw new OAuthError('invalid_scope');
      const pair=rotatedPair(input.refresh_token,r.rotation_nonce);
      return {access_token:pair.access,token_type:'Bearer',expires_in:3600,scope:r.rotated_scopes.join(' '),refresh_token:pair.refresh};
    }
    const scopes=subset(input.scope,r.scopes);
    const nonce=randomBytes(32);
    const pair=rotatedPair(input.refresh_token,nonce);
    await client.query('UPDATE oauth_refresh_tokens SET used_at=clock_timestamp(),rotation_nonce=$2,rotated_scopes=$3 WHERE token_hash=$1',
      [hash,nonce,scopes]);
    const access=await issueAccess(client,r.family_id,scopes,pair.access);
    await this.newRefresh(client,r.family_id,pair.refresh);
    await record('oauthRotated',r.user_id);
    return {...access,refresh_token:pair.refresh};
  }

  private async machineAccess(client:PoolClient,app:App,input:TokenInput,record:RecordTokenActivity) {
    if (!app.service_account_id || app.auth_method==='none') throw new OAuthError('unauthorized_client');
    const scopes=input.scope===undefined?app.scopes:subset(input.scope,grantableOauthScopes(app.scopes));
    if (scopes.some(s=>['offline_access','openid','profile','email','system:admin'].includes(s))) throw new OAuthError('invalid_scope');
    const active=await client.query(`SELECT FROM users u WHERE id=$1 AND service_account AND active
      AND NOT EXISTS(SELECT FROM plugin_installations p WHERE p.account_id=u.id) FOR SHARE OF u`,[app.service_account_id]);
    if (!active.rowCount) throw invalidGrant();
    const grant=await consentGrant(client,app.id,app.service_account_id,scopes,input.resource);
    const {rows:[family]}=await client.query<{id:string}>('INSERT INTO oauth_families(grant_id,scopes) VALUES($1,$2) RETURNING id',[grant,scopes]);
    await record('oauthMachineIssued',app.service_account_id);
    return issueAccess(client,family!.id,scopes);
  }

  @oauthErrors() @SignedPublic() @Post('introspect') @HttpCode(200) @ApiResponse(inspectResponse) @ApiBodyMediaType('application/x-www-form-urlencoded')
  inspect(@Req() req:Request,@Res({passthrough:true}) res:Response,@ApiBody(inspectRequest) body:unknown) {
    return this.run(req,res,inspectRequest,body,async (client,app,input)=>{
      if (app.auth_method==='none') throw invalidClient();
      if (!app.allowed) return {active:false};
      const {rows:[token]}=await client.query<{sub:string;scope:string;exp:number;token_type:string}>(`SELECT user_id AS sub,
        array_to_string(scopes,' ') AS scope,floor(extract(epoch FROM expires_at))::int AS exp,'Bearer' AS token_type,coalesce(resource,$3) AS aud
        FROM oauth_access_audiences WHERE token_hash=$1 AND client_id=$2 UNION ALL
        SELECT g.user_id,array_to_string(f.scopes,' '),floor(extract(epoch FROM r.expires_at))::int,'refresh_token',coalesce(bound.resource,$3)
        FROM oauth_refresh_tokens r JOIN oauth_families f ON f.id=r.family_id JOIN oauth_live_grants g ON g.id=f.grant_id
        JOIN oauth_grants bound ON bound.id=g.id WHERE r.token_hash=$1 AND g.client_id=$2 AND f.scopes <@ g.scopes AND f.revoked_at IS NULL
          AND r.used_at IS NULL AND r.expires_at>statement_timestamp()`,[tokenHash(input.token),app.id,issuer()]);
      return token?{active:true,client_id:app.id,...token}:{active:false};
    });
  }

  @oauthErrors() @SignedPublic() @Post('revoke') @HttpCode(200) @ApiResponse(z.void()) @ApiBodyMediaType('application/x-www-form-urlencoded')
  revoke(@Req() req:Request,@Res({passthrough:true}) res:Response,@ApiBody(inspectRequest) body:unknown) {
    return this.run(req,res,inspectRequest,body,async (client,app,input,record)=>{
      const args=[tokenHash(input.token),app.id];
      const access=await client.query<{user_id:string}>(`UPDATE oauth_access_tokens a SET revoked_at=now() FROM oauth_families f JOIN oauth_grants g ON g.id=f.grant_id
        WHERE a.token_hash=$1 AND a.family_id=f.id AND g.client_id=$2 AND a.revoked_at IS NULL RETURNING g.user_id`,args);
      const refresh=await client.query<{user_id:string}>(`UPDATE oauth_families f SET revoked_at=now() FROM oauth_refresh_tokens r,oauth_grants g
        WHERE f.id=r.family_id AND r.token_hash=$1 AND g.id=f.grant_id AND g.client_id=$2 AND f.revoked_at IS NULL RETURNING g.user_id`,args);
      const revoked=access.rows[0]??refresh.rows[0];
      if (revoked) await record('oauthRevoked',revoked.user_id);
    });
  }
}
