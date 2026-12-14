import {Controller,Get,Header,HttpCode,Inject,Injectable,Req,Res} from '@nestjs/common';
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {idSchema,type MfaLoginStep} from '@taskcup/shared';
import type {Request,Response} from 'express';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {ApiError,Database,Public,SignedPublic,UnscopedParams,parse,tokenHash,type Transaction} from '../../core';
import {ApiAdditionalResponse,ApiRequestHeaders,ApiMediaType,ApiParam,ApiResponse} from '../../core/api-schema';
import {appendAudit,clientFamily} from '../../core/audit';
import {clientAddress,fromTrustedProxy} from '../../core/client-address';
import {Retention} from '../../core/retention';
import {MfaFactors} from '../mfa';
import {SecretStore} from '../secrets';
import {finishAccountLogin,finishFederationResponse,type DirectorySessionAuthority,type SessionOptions} from '../sessions';
import {authenticateDirectory,validateCrowdSession} from './connectors';
import {sourceSecret,sourceSettings,type StoredSource} from './sources';

const refused = () => new ApiError(403,'DIRECTORY_SIGN_IN_REJECTED','Directory sign-in could not be completed');
const crowdBucketPrefix = 'directory-sync:crowd-';
export const directoryPasswordTimeoutMs = 4000;
type DirectoryProof = DirectorySessionAuthority & {userId:string;externalId:string};

async function reserveCrowdAttempt(db:Database,bucket:string,limit:number) {
  const {rows:[row]} = await db.pool.query<{retryAfter:number}>(`
    INSERT INTO login_limits AS b(bucket,attempts,expires_at) VALUES($1,1,statement_timestamp()+interval '1 minute')
    ON CONFLICT(bucket) DO UPDATE SET
      attempts=CASE WHEN b.expires_at<=statement_timestamp() THEN 1 ELSE least(b.attempts+1,$2::int+1) END,
      expires_at=CASE WHEN b.expires_at<=statement_timestamp() THEN excluded.expires_at ELSE b.expires_at END
    RETURNING CASE WHEN attempts<=$2 THEN 0
      ELSE greatest(1,ceil(extract(epoch FROM expires_at-statement_timestamp()))::int) END AS "retryAfter"`,[bucket,limit]);
  return row!.retryAfter;
}

@Injectable()
export class DirectoryAuthentication {
  constructor(@Inject(Database) private readonly db:Database,@Inject(SecretStore) private readonly secrets:SecretStore) {}

  // The password endpoint applies its normal IP, account and CAPTCHA budgets before this lookup.
  async password(userId:string,password:string,signal:AbortSignal) {
    const {rows:[source]} = await this.db.pool.query<StoredSource & {externalId:string;username:string}>(`
      SELECT ${sourceSettings},d.external_id AS "externalId",
        coalesce(CASE WHEN d.profile ? 'bindUsername' THEN d.profile->>'bindUsername' ELSE d.profile->>'username' END,
          d.profile->>'upn',u.email) AS username
      FROM directory_sync_users d JOIN directory_sync_sources s ON s.id=d.source_id JOIN users u ON u.id=d.user_id
      WHERE d.user_id=$1 AND d.external_id IS NOT NULL AND directory_login_allowed(s.id,d.user_id,s.revision)`,[userId]);
    if (!source || (source.provider!=='ldap' && source.provider!=='crowd')) return null;
    const secret = await this.secrets.read(this.db.pool,sourceSecret(source.id));
    if (signal.aborted || !secret) return null;
    const externalId = await authenticateDirectory(this.db,source,secret,source.username,password,signal).catch(()=>null);
    if (signal.aborted || externalId!==source.externalId) return null;
    return {sourceId:source.id,revision:source.revision,externalId,userId};
  }

  async recheck(client:PoolClient,proof:DirectoryProof) {
    const {rowCount} = await client.query(`SELECT FROM directory_sync_sources s JOIN directory_sync_users d ON d.source_id=s.id
      WHERE s.id=$1 AND s.revision=$2 AND d.user_id=$3 AND d.external_id=$4
        AND directory_login_allowed(s.id,d.user_id,s.revision) FOR SHARE OF s,d`,
    [proof.sourceId,proof.revision,proof.userId,proof.externalId]);
    return !!rowCount;
  }
}

export function bindDirectoryFactor(tx:Transaction,step:MfaLoginStep,authority:DirectorySessionAuthority) {
  return tx.client.query(`UPDATE mfa_factor_challenges SET directory_source_id=$2,directory_revision=$3
    WHERE token_hash=$1`,[tokenHash(step.ticket),authority.sourceId,authority.revision]);
}

const signInOptions = z.object({items:z.array(z.object({id:idSchema,name:z.string(),provider:z.enum(['kerberos','crowd'])}))});
const principalPattern = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})@([A-Za-z0-9][A-Za-z0-9.-]{0,252})$/;

@Injectable()
export class DirectorySignInRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database) { super(); }
  async purge() {
    const result = await this.db.pool.query(`DELETE FROM directory_sync_proxy_nonces WHERE digest IN
      (SELECT digest FROM directory_sync_proxy_nonces WHERE expires_at<statement_timestamp()
        ORDER BY expires_at,digest LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
    const budgets = await this.db.pool.query(`DELETE FROM login_limits WHERE bucket IN (
      SELECT bucket FROM login_limits WHERE expires_at<=statement_timestamp() AND starts_with(bucket,$1)
      ORDER BY expires_at,bucket LIMIT 1000 FOR UPDATE SKIP LOCKED)`,[crowdBucketPrefix]);
    return Math.max(result.rowCount??0,budgets.rowCount??0);
  }
}

@Controller('directory-sync')
export class DirectorySignInController {
  constructor(@Inject(Database) private readonly db:Database,@Inject(MfaFactors) private readonly factors:MfaFactors,
    @Inject(SecretStore) private readonly secrets:SecretStore,@Inject(DirectoryAuthentication) private readonly identities:DirectoryAuthentication) {}

  @Get('sign-in') @Public() @ApiResponse(signInOptions)
  async options() {
    const proxy = !!proxySigningKey() && !!process.env.TRUSTED_PROXY_HOST;
    const {rows:items} = await this.db.pool.query(`SELECT id,name,CASE WHEN provider='ldap' THEN 'kerberos' ELSE 'crowd' END AS provider
      FROM directory_sync_sources WHERE enabled AND ((provider='ldap' AND config ? 'kerberosRealm' AND $1)
        OR (provider='crowd' AND config ? 'ssoCookie')) ORDER BY name,id LIMIT 50`,[proxy]);
    return {items};
  }

  @Get('crowd/:directorySourceId') @UnscopedParams('directorySourceId') @SignedPublic()
  @Header('Cache-Control','no-store') @ApiAdditionalResponse(403,429) @HttpCode(303) @ApiMediaType('text/plain') @ApiResponse(z.string())
  async crowd(@ApiParam('directorySourceId',idSchema) value:string,@Req() req:Request,@Res() res:Response) {
    return redirectDirectoryErrors(req,res,()=>this.crowdLogin(value,req,res));
  }

  private async crowdLogin(value:string,req:Request,res:Response) {
    const sourceId = parse(idSchema,value).toLowerCase();
    const ip = await clientAddress(req);
    const {rows:[source]} = await this.db.pool.query<StoredSource>(`SELECT ${sourceSettings}
      FROM directory_sync_sources s WHERE s.id=$1 AND s.enabled AND s.provider='crowd'`,[sourceId]);
    if (source?.provider!=='crowd' || !source.config.ssoCookie) throw refused();
    const prefix = source.config.ssoCookie+'=';
    const token = req.get('cookie')?.split(';').map(item=>item.trim()).find(item=>item.startsWith(prefix))?.slice(prefix.length);
    if (!token || !/^[A-Za-z0-9._~+/=%-]{8,1024}$/.test(token)) throw refused();
    const retryAfter = await reserveCrowdAttempt(this.db,crowdBucketPrefix+'ip:'+tokenHash(ip),20) ||
      await reserveCrowdAttempt(this.db,crowdBucketPrefix+'source:'+sourceId,120);
    if (retryAfter) {
      res.setHeader('Retry-After',String(retryAfter));
      throw new ApiError(429,'RATE_LIMITED','Too many sign-in attempts');
    }
    const secret = await this.secrets.read(this.db.pool,sourceSecret(sourceId));
    if (!secret) throw refused();
    const externalId = await validateCrowdSession(this.db,source,secret,token,ip,AbortSignal.timeout(4000)).catch(()=>null);
    if (!externalId) throw refused();
    const result = await this.db.transaction(async tx=>{
      const {rows:[person]} = await tx.client.query<{user_id:string}>(`
        SELECT user_id FROM directory_sync_users WHERE source_id=$1 AND external_id=$2 AND removed_at IS NULL`,[sourceId,externalId]);
      if (!person) throw refused();
      return this.complete(tx,{sourceId,revision:source.revision,userId:person.user_id,externalId},
        {ip,userAgent:req.get('user-agent')},'crowd');
    });
    return finishFederationResponse(res,result);
  }

  @Get('windows/:directorySourceId') @UnscopedParams('directorySourceId') @SignedPublic()
  @ApiRequestHeaders({
    'x-taskcup-directory-principal':z.string().regex(principalPattern),
    'x-taskcup-directory-time':z.string().regex(/^\d{10}$/),
    'x-taskcup-directory-nonce':z.string().regex(/^[A-Za-z0-9_-]{24,64}$/),
    'x-taskcup-directory-proof':z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  })
  @Header('Cache-Control','no-store') @ApiAdditionalResponse(403) @HttpCode(303) @ApiMediaType('text/plain') @ApiResponse(z.string())
  async windows(@ApiParam('directorySourceId',idSchema) value:string,@Req() req:Request,@Res() res:Response) {
    return redirectDirectoryErrors(req,res,()=>this.windowsLogin(value,req,res));
  }

  private async windowsLogin(value:string,req:Request,res:Response) {
    const sourceId = parse(idSchema,value).toLowerCase();
    const principal = req.get('x-taskcup-directory-principal') ?? '';
    const match = principalPattern.exec(principal);
    const stamp = req.get('x-taskcup-directory-time') ?? '';
    const nonce = req.get('x-taskcup-directory-nonce') ?? '';
    const signature = req.get('x-taskcup-directory-proof') ?? '';
    const key = proxySigningKey();
    if (!key || !match || !/^\d{10}$/.test(stamp) || Math.abs(Date.now()/1000-Number(stamp))>45 ||
        !/^[A-Za-z0-9_-]{24,64}$/.test(nonce) || !/^[A-Za-z0-9_-]{43}$/.test(signature) || !await fromTrustedProxy(req))
      throw refused();
    const expected = createHmac('sha256',key).update([sourceId,principal,stamp,nonce].join('\n')).digest('base64url');
    if (!timingSafeEqual(Buffer.from(expected),Buffer.from(signature))) throw refused();
    const ip = await clientAddress(req);
    return this.db.transaction(async tx=>{
      const {rows:[source]} = await tx.client.query<StoredSource>(`SELECT ${sourceSettings}
        FROM directory_sync_sources s WHERE s.id=$1 AND s.provider='ldap' AND s.enabled FOR SHARE`,[sourceId]);
      if (source?.provider!=='ldap' || !source.config.kerberosRealm) throw refused();
      const suffix = match[2]!.toLowerCase();
      const realmMatches = source.config.kerberosRealm.toLowerCase()===suffix;
      const username = realmMatches ? match[1]!.toLowerCase() : null;
      const upn = realmMatches || source.config.kerberosDomain===suffix ? principal.toLowerCase() : null;
      if (!username && !upn) throw refused();
      // Before a resync, a custom AD login attribute may occupy the legacy username field.
      const customAdLogin = source.config.vendor==='ad' && !!source.config.userNameAttribute &&
        source.config.userNameAttribute.toLowerCase()!=='samaccountname';
      const {rows:people} = await tx.client.query<{userId:string;externalId:string}>(`
        SELECT user_id AS "userId",external_id AS "externalId" FROM directory_sync_users
        WHERE source_id=$1 AND removed_at IS NULL AND external_id IS NOT NULL
          AND ((lower(profile->>'username')=$2 AND (NOT $4 OR profile ? 'bindUsername')) OR lower(profile->>'upn')=$3)
        LIMIT 2 FOR SHARE`,[sourceId,username,upn,customAdLogin]);
      if (people.length!==1) throw refused();
      const consumed = await tx.client.query('INSERT INTO directory_sync_proxy_nonces(digest) VALUES($1) ON CONFLICT DO NOTHING',
        [tokenHash(sourceId+':'+nonce)]);
      if (!consumed.rowCount) throw refused();
      return this.complete(tx,{sourceId,revision:source.revision,...people[0]!},{ip,userAgent:req.get('user-agent')},'kerberos');
    }).then(result=>finishFederationResponse(res,result));
  }

  private async complete(tx:Transaction,proof:DirectoryProof,options:SessionOptions,method:'kerberos'|'crowd') {
    if (!await this.identities.recheck(tx.client,proof) ||
      !(await tx.client.query('SELECT FROM users WHERE id=$1 AND active FOR UPDATE',[proof.userId])).rowCount) throw refused();
    const step = await this.factors.beginPasswordFactor(tx,proof.userId,options);
    await appendAudit(tx.client,{id:proof.userId},{action:'directory-sync.manage',via:'system',actorId:null,credentialId:null,
      projectId:null,objectId:proof.userId,ip:options.ip??null,userAgent:clientFamily(options.userAgent),
      details:{method:'GET',route:'directory-sync/sign-in/'+method}});
    if (step) {
      await bindDirectoryFactor(tx,step,proof);
      const handoff = randomBytes(32).toString('hex');
      const reference = tokenHash(handoff);
      await tx.client.query('INSERT INTO sso_factor_handoffs(token_hash,ticket_hash) VALUES($1,$2)',[reference,tokenHash(step.ticket)]);
      await this.secrets.put(tx.client,{namespace:'sso-factor',reference},JSON.stringify(step));
      return {handoff};
    }
    const result = await finishAccountLogin(tx,proof.userId,{...options,directory:proof});
    if (!('session' in result)) throw refused();
    return {session:result.session};
  }
}

function proxySigningKey() {
  const encoded = process.env.DIRECTORY_PROXY_HMAC_KEY ?? '';
  if (!/^[A-Za-z0-9_-]{43}$/.test(encoded)) return null;
  const key = Buffer.from(encoded,'base64url');
  return key.length===32 && key.toString('base64url')===encoded ? key : null;
}

async function redirectDirectoryErrors(req:Request,res:Response,complete:()=>Promise<Response|string|void>) {
  try {
    return await complete();
  } catch(error) {
    if (error instanceof ApiError && error.getStatus()!==429 && req.get('accept')?.includes('text/html'))
      return res.redirect(303,'/login?sso=error&code=DIRECTORY_SIGN_IN_REJECTED');
    throw error;
  }
}
