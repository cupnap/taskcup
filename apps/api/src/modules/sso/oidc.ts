import {Controller,Get,Header,HttpCode,Inject,Post,Req,Res} from '@nestjs/common';
import type {Request,Response} from 'express';
import {randomBytes} from 'node:crypto';
import * as oidc from 'openid-client';
import {z} from 'zod';
import {urlCheck,idSchema} from '@taskcup/shared';
import {AccessService,AdminVerificationEndpoint,Database,parse,Public,Require,SessionOnly,SignedPublic,tokenHash,UnscopedParams,type ActorRequest} from '../../core';
import {ApiBody,ApiBodyMediaType,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {clientAddress} from '../../core/client-address';
import {admitLoginStep, LoginIpAdmission, recoverLoginIp, type LoginRequest} from '../../core/login-admission';
import {SecretStore} from '../secrets';
import {cookieOptions} from '../sessions';
import {Federation,finishFederationResponse,rejected,type Provider} from './federation';
import {siteOutbound} from '../../core/outbound';
import {oidcTransport,authorization,discover,exchange,type OidcMetadata} from './oidc-protocol';
import {beginReauthentication,completeReauthentication,reauthInput,type Reauthentication} from './reauth';
import {cancelled,ssoCallback} from './callback';

const emptyBody = z.object({}).strict().optional();
const callbackSchema = z.object({
  state:z.string().regex(/^[\w-]{43}$/),code:z.string().min(1).max(8192).optional(),
  iss:z.string().max(2048).optional(),error:z.string().min(1).max(256).optional(),
});
type Pending = {nonce:string;verifier:string;metadata:OidcMetadata;reauth?:Reauthentication};
function redirectUri(id:string) {
  return new URL('/api/sso/oidc/'+id+'/callback',process.env.APP_ORIGIN ?? 'http://localhost:5173');
}
function bindingName(state:string) { return (cookieOptions().secure?'__Host-':'')+'taskcup_oidc_'+state; }
function bindingCookie(id:string) {
  const options = cookieOptions();
  return {...options,path:options.secure?'/':redirectUri(id).pathname,sameSite:options.secure?'none' as const:'lax' as const};
}

@Controller('sso/oidc/:providerId')
export class OidcController {
  constructor(@Inject(Database) private readonly db:Database,@Inject(Federation) private readonly federation:Federation,
    @Inject(AccessService) private readonly access:AccessService,@Inject(SecretStore) private readonly secrets:SecretStore) {}

  @Public() @Post('start') @LoginIpAdmission('bootstrap') @UnscopedParams('providerId') @Header('Cache-Control','no-store')
  @ApiResponse(z.object({url:z.string().check(urlCheck)}))
  async start(@ApiParam('providerId',idSchema) id:string,@ApiBody(emptyBody) input:unknown,
    @Req() req:Request,@Res({passthrough:true}) res:Response) {
    parse(emptyBody,input);
    return this.begin(await this.federation.provider(id,'oidc'),req,res);
  }

  @Require('mfa.admin.verify') @SessionOnly() @AdminVerificationEndpoint()
  @Post('reauth') @HttpCode(200) @UnscopedParams('providerId') @Header('Cache-Control','no-store')
  @ApiResponse(z.object({url:z.string().check(urlCheck)}))
  async reauth(@ApiParam('providerId',idSchema) id:string,@ApiBody(reauthInput) input:unknown,
    @Req() req:ActorRequest,@Res({passthrough:true}) res:Response) {
    const {returnTo} = parse(reauthInput,input) ?? {returnTo:'/admin/sso'};
    const provider = await this.federation.provider(id,'oidc');
    return this.begin(provider,req,res,await beginReauthentication(this.db,provider,req.actor,returnTo));
  }

  private async begin(provider:Provider,req:Request,res:Response,reauth?:Reauthentication) {
    const {id} = provider;
    await admitLoginStep(this.db.pool,req,'sso:oidc',60);
    const metadata = await discover(provider,siteOutbound(this.db.pool));
    const verifier = oidc.randomPKCECodeVerifier();
    const nonce = oidc.randomNonce();
    const state = oidc.randomState();
    const browser = randomBytes(32).toString('hex');
    const url = authorization(metadata,provider.config.clientId!,redirectUri(id).href,nonce,state,
      await oidc.calculatePKCECodeChallenge(verifier),!!reauth);
    await this.db.transaction(async ({client})=>{
      await client.query('DELETE FROM sso_requests WHERE expires_at<=statement_timestamp()');
      const inserted = await client.query(`INSERT INTO sso_requests(state_hash,browser_hash,provider_id,revision,payload)
        SELECT $1,$2,id,revision,$3 FROM sso_providers WHERE id=$4 AND revision=$5 AND enabled FOR SHARE`,
      [tokenHash(state),tokenHash(browser),{nonce,verifier,metadata,reauth},id,provider.revision]);
      if (!inserted.rowCount) throw rejected();
    });
    res.cookie(bindingName(state),browser,{...bindingCookie(id),maxAge:300_000});
    return {url:url.href};
  }

  @Public() @Get('callback') @LoginIpAdmission('credential') @HttpCode(303) @UnscopedParams('providerId') @ApiResponse(z.void())
  callback(@ApiParam('providerId',idSchema) id:string,@ApiQuery(callbackSchema) query:unknown,@Req() req:LoginRequest,@Res() res:Response) {
    const providerId = parse(idSchema,id);
    return ssoCallback(res,()=>this.complete(providerId,query,req,res));
  }

  @ApiBodyMediaType('application/x-www-form-urlencoded')
  @SignedPublic() @Post('callback') @LoginIpAdmission('credential') @HttpCode(303) @UnscopedParams('providerId') @ApiResponse(z.void())
  formPost(@ApiParam('providerId',idSchema) id:string,@ApiBody(callbackSchema) body:unknown,@Req() req:LoginRequest,@Res() res:Response) {
    const providerId = parse(idSchema,id);
    return ssoCallback(res,async ()=>{
      if (!req.is('application/x-www-form-urlencoded')) throw rejected();
      await this.complete(providerId,body,req,res);
    });
  }

  private async complete(id:string,input:unknown,req:LoginRequest,res:Response) {
    // Each sign-in returns here once per start, before the API IP rule recovers an administrator.
    await admitLoginStep(this.db.pool,req,'sso:oidc-callback',60);
    const provider = await this.federation.provider(id,'oidc');
    const {state,code,iss,error} = parse(callbackSchema,input);
    const name = bindingName(state);
    const browser = (req.get('cookie') ?? '').split(';').map(v=>v.trim()).find(v=>v.startsWith(name+'='))?.slice(name.length+1);
    if (!browser || !/^[\da-f]{64}$/.test(browser)) throw rejected();
    const pending = await this.db.transaction(async ({client})=>{
      const {rows:[live]} = await client.query(
        'SELECT 1 FROM sso_providers WHERE id=$1 AND enabled AND revision=$2 FOR SHARE',[id,provider.revision]);
      if (!live) throw rejected();
      const {rows:[row]} = await client.query<{payload:Pending}>(`DELETE FROM sso_requests WHERE state_hash=$1
        AND browser_hash=$2 AND provider_id=$3 AND revision=$4 AND expires_at>statement_timestamp() RETURNING payload`,
      [tokenHash(state),tokenHash(browser),id,provider.revision]);
      if (!row) throw rejected();
      return {...row.payload,secret:await this.secrets.read(client,{namespace:'sso',reference:id})};
    });
    res.clearCookie(name,bindingCookie(id));
    if (error==='access_denied') throw cancelled();
    if (error || !code) throw rejected();
    const url = redirectUri(id);
    url.searchParams.set('state',state);
    url.searchParams.set('code',code);
    if (iss) url.searchParams.set('iss',iss);
    const {claims,authenticatedAt} = await exchange(provider,pending.metadata,pending.secret,url,state,pending.nonce,pending.verifier,{fresh:!!pending.reauth,request:oidcTransport(siteOutbound(this.db.pool))});
    if (pending.reauth) {
      await completeReauthentication(this.db,this.access,provider,pending.reauth,claims,authenticatedAt);
      return res.redirect(303,pending.reauth.returnTo);
    }
    const options={userAgent:req.get('user-agent'),ip:await clientAddress(req)};
    const login = await recoverLoginIp(req,limit=>this.federation.login(provider,claims,options,limit));
    return finishFederationResponse(res,login);
  }
}
