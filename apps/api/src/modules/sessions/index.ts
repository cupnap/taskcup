import { Controller, Delete, Get, HttpCode, Inject, Injectable, Module, Post, Put, Req } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { CookieOptions, Response } from 'express';
import type { PoolClient } from 'pg';
import {
  accountSessionSchema, idSchema, pageResultSchema, pageSchema, securityPolicySchema,
  type Actor, type SecurityPolicy,
} from '@taskcup/shared';
import { ApiError, Database, Require, SessionOnly, UnscopedParams, parse, sessionCookie, tokenHash,
  type ActorRequest, type Transaction } from '../../core';
import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { appendAudit, clientFamily, sessionDevice } from '../../core/audit';
import { queryPage } from '../../core/pagination';
import { passwordRenewal } from './password';
import { securityPolicy } from './policy';
import { recordSignIn } from '../audit';

export { requiresMfa, securityPolicy } from './policy';
export { hashPassword, installPassword, validatePassword } from './password';
export {
  accountProofTransaction, accountSessionProof, checkAccountPassword, invalidCredentials,
  lockPasswordAccount, rateLimited, resetBudget, takeBudget,
} from './verification';

export function cookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.COOKIE_SECURE !== 'false',
    path: '/',
  };
}
export type DirectorySessionAuthority = {sourceId:string;revision:number};
export type SessionOptions = {directory?:DirectorySessionAuthority;remember?: boolean; userAgent?: string; ip?: string; mfa?: boolean; federatedProviderId?: string};
type IssuedSession = {id: string; secret: string; maxAge?: number};

export function writeSessionCookie(res: Response, session: IssuedSession) {
  res.cookie(sessionCookie, session.secret, {...cookieOptions(), maxAge: session.maxAge});
}

export const handoffCookie = () => (cookieOptions().secure?'__Host-':'')+'taskcup_sso_factor';
export const handoffOptions = () => ({...cookieOptions(),path:cookieOptions().secure?'/':'/api/sso/factor'});

export function finishFederationResponse(res:Response,result:{session?:IssuedSession;handoff?:string}) {
  res.setHeader('Cache-Control','no-store');
  if (result.handoff) {
    res.cookie(handoffCookie(),result.handoff,{...handoffOptions(),maxAge:120_000});
    return res.redirect(303,'/login?sso=factor');
  }
  writeSessionCookie(res,result.session!);
  return res.redirect(303,'/');
}

// Sign-in and revocation take the same user lock before changing sessions.
export async function finishAccountLogin(tx: Transaction, userId: string, options: SessionOptions) {
  const policy = await securityPolicy(tx.client, true);
  const {client} = tx;
  if ((await client.query('SELECT FROM users WHERE id=$1 AND NOT directory_product_allowed(users)', [userId])).rowCount)
    throw new ApiError(403, 'FORBIDDEN', 'Taskcup access requires membership in a product access group');
  if (options.directory && !(await client.query('SELECT WHERE directory_login_allowed($1,$2,$3)',
    [options.directory.sourceId,userId,options.directory.revision])).rowCount)
    throw new ApiError(403,'SSO_REQUIRED','Sign in with your identity provider');
  if (!options.directory && !options.federatedProviderId && (await client.query(
    'SELECT 1 FROM users WHERE id=$1 AND NOT sso_local_allowed(users)', [userId],
  )).rowCount) throw new ApiError(403,'SSO_REQUIRED','Sign in with your identity provider');
  const renewal = !options.directory && !options.federatedProviderId && await passwordRenewal(tx, userId, policy.passwordMaxAgeDays);
  if (renewal) return renewal;
  const remembered = options.remember === true && policy.rememberDays > 0;
  const {rows:[rule]}=await client.query<{session_hours:number|null}>(
    'SELECT session_hours FROM policy_account_requirements($1)',[userId]);
  const hours = Math.min(remembered ? policy.rememberDays * 24 : policy.sessionHours, rule?.session_hours ?? Infinity);
  const secret = randomBytes(32).toString('hex');
  const {browser,os} = sessionDevice(options.userAgent);
  const ip = options.ip && isIP(options.ip) ? options.ip : null;
  const deviceKey = tokenHash(JSON.stringify([browser, options.userAgent?.slice(0,512) ?? '', options.ip ?? '']));
  const {rows: [session]} = await client.query<{id: string}>(`
    INSERT INTO sessions(user_id,token_hash,expires_at,device,remembered,mfa_verified,device_os,client_ip,sso_provider_id,directory_source_id,directory_revision)
    VALUES($1,$2,statement_timestamp()+$3*interval '1 hour',$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
  [userId, tokenHash(secret), hours, browser, remembered, options.mfa === true, os, ip, options.federatedProviderId ?? null,options.directory?.sourceId ?? null,options.directory?.revision ?? null]);
  await client.query('UPDATE users SET last_login_at=statement_timestamp() WHERE id=$1', [userId]);
  const known = await client.query(`
    UPDATE account_devices SET last_seen_at=statement_timestamp() WHERE user_id=$1 AND fingerprint=$2`, [userId, deviceKey]);
  if (!known.rowCount) {
    await client.query('INSERT INTO account_devices(user_id,fingerprint) VALUES($1,$2)', [userId, deviceKey]);
    tx.publish({type: 'mfa.security.notice', payload: {userId, kind: 'new-device'}});
  }
  await client.query(`DELETE FROM account_devices WHERE user_id=$1 AND fingerprint NOT IN (
    SELECT fingerprint FROM account_devices WHERE user_id=$1 ORDER BY last_seen_at DESC,fingerprint LIMIT 30)`, [userId]);
  await client.query('DELETE FROM sessions WHERE user_id=$1 AND expires_at<=statement_timestamp()', [userId]);
  const event = options.mfa ? 'twoFactorSignIn' : options.federatedProviderId ? 'federatedSignIn' :
    options.directory ? 'directorySignIn' : 'signedIn';
  await recordSignIn(tx,{userId,ip,userAgent:options.userAgent,event,route:'/auth/sign-in'});
  return {session: {id: session!.id, secret, maxAge: remembered ? hours*3_600_000 : undefined}};
}

async function lockAccount(client: PoolClient, userId: string) {
  const {rowCount} = await client.query(
    "SELECT 1 FROM users WHERE id=$1 AND status='active' AND NOT service_account FOR UPDATE", [userId],
  );
  if (!rowCount) throw new ApiError(404, 'NOT_FOUND', 'Account not found');
}

type SessionInfo = {
  id: string; createdAt: Date; lastSeenAt: Date; expiresAt: Date; device: string;
  current: boolean; remembered: boolean; os: string; ip: string|null;
};

export async function revokeSessions(tx: Transaction, userId: string, keepId?: string) {
  await tx.client.query('UPDATE users SET session_generation=session_generation+1 WHERE id=$1', [userId]);
  await tx.client.query('DELETE FROM account_password_renewals WHERE user_id=$1', [userId]);
  await tx.client.query(
    'DELETE FROM sessions WHERE user_id=$1 AND ($2::uuid IS NULL OR id<>$2)',
    [userId, keepId ?? null],
  );
  if (keepId)
    await tx.client.query(
      'UPDATE sessions SET admin_verified_until=NULL,tokens_verified_until=NULL WHERE id=$1', [keepId],
    );
  tx.publish({ type: 'session.revoked', payload: { userId } });
}

@Injectable()
export class Sessions {
  constructor(@Inject(Database) private readonly db: Database) {}

  revoke = revokeSessions;
  async logout(tx: Transaction, userId: string, sessionId: string, context:{ip:string|null;userAgent?:string}) {
    const removed = await tx.client.query('DELETE FROM sessions WHERE id=$1 AND user_id=$2', [
      sessionId,
      userId,
    ]);
    if (removed.rowCount) await appendAudit(tx.client,null,{
      actorId:userId,via:'session',credentialId:null,action:'auth.sign-out',projectId:null,objectId:userId,
      ip:context.ip,userAgent:clientFamily(context.userAgent),details:{method:'POST',route:'/auth/logout'},
      subject:{event:'signedOut',name:null},
    });
    tx.publish({ type: 'session.revoked', payload: { userId } });
  }

  async list(actor: Actor, input: unknown) {
    const page = parse(pageSchema, input);
    return queryPage<SessionInfo>(this.db, {
      sql: `SELECT s.id, s.id=$2 AS current, s.device, s.created_at AS "createdAt",s.last_seen_at AS "lastSeenAt",
        account_session_expiry(s,p) AS "expiresAt",s.remembered,s.device_os AS os,host(s.client_ip) AS ip
        FROM sessions s CROSS JOIN account_security_policy p
        WHERE s.user_id=$1 AND account_session_live(s,p)`,
      values: [actor.id, actor.sessionId],
    }, page, {
      keys: [{column:'lastSeenAt',direction:'desc'}],
      id: {column:'id',direction:'desc'},
    });
  }

  async remove(actor: Actor, target: string) {
    const id = parse(idSchema, target);
    await this.db.transaction(async tx => {
      await lockAccount(tx.client, actor.id);
      const {rowCount} = await tx.client.query('DELETE FROM sessions WHERE id=$1 AND user_id=$2', [id, actor.id]);
      if (!rowCount) throw new ApiError(404, 'NOT_FOUND', 'Session not found');
      tx.publish({type:'session.revoked',payload:{userId:actor.id}});
    });
  }

  async removeAll(userId: string, keepId?: string) {
    parse(idSchema, userId);
    await this.db.transaction(async tx => {
      await lockAccount(tx.client, userId);
      await this.revoke(tx, userId, keepId);
    });
  }

  async forcePassword(userId: string) {
    parse(idSchema, userId);
    await this.db.transaction(async tx => {
      await lockAccount(tx.client, userId);
      await tx.client.query('UPDATE users SET password_renewal_required=true WHERE id=$1', [userId]);
      await tx.client.query('DELETE FROM account_links WHERE user_id=$1', [userId]);
      await tx.client.query('SELECT oauth_withdraw_account($1)', [userId]);
      await this.revoke(tx, userId);
      await tx.client.query('UPDATE api_tokens SET revoked_at=statement_timestamp() WHERE owner_id=$1 AND revoked_at IS NULL', [userId]);
    });
  }

  async updatePolicy(input: unknown) {
    const policy: SecurityPolicy = parse(securityPolicySchema, input);
    return this.db.transaction(async tx => {
      // Serialize policy writes before clamping sessions from the previous policy.
      await tx.client.query('SELECT 1 FROM account_security_policy FOR UPDATE');
      const previous = await securityPolicy(tx.client);
      await tx.client.query(`
        UPDATE account_security_policy SET password_min_length=$1,password_min_score=$2,password_history=$3,
          password_max_age_days=$4,session_hours=$5,idle_minutes=$6,remember_days=$7,captcha_after=$8,
          admin_reauth_minutes=$9,token_verification=$10`,
      [policy.passwordMinLength,policy.passwordMinScore,policy.passwordHistory,policy.passwordMaxAgeDays,
        policy.sessionHours,policy.idleMinutes,policy.rememberDays,policy.captchaAfter,
        policy.adminReauthMinutes,policy.tokenVerification]);
      const {rowCount} = await tx.client.query(
        'SELECT id FROM permission_groups WHERE id=ANY($1::uuid[]) ORDER BY id FOR KEY SHARE', [policy.requireMfaGroupIds],
      );
      if (rowCount !== policy.requireMfaGroupIds.length)
        throw new ApiError(404, 'NOT_FOUND', 'Security policy group not found');
      await tx.client.query('DELETE FROM account_security_mfa_groups WHERE NOT (group_id=ANY($1::uuid[]))', [policy.requireMfaGroupIds]);
      await tx.client.query(`
        INSERT INTO account_security_mfa_groups(group_id)
        SELECT unnest($1::uuid[]) ON CONFLICT DO NOTHING`, [policy.requireMfaGroupIds]);
      if (previous.sessionHours !== policy.sessionHours || previous.rememberDays !== policy.rememberDays)
        await tx.client.query(`
          UPDATE sessions s SET expires_at=account_session_expiry(s,p) FROM account_security_policy p
          WHERE s.expires_at>account_session_expiry(s,p)`);
      if (previous.adminReauthMinutes !== policy.adminReauthMinutes || previous.tokenVerification !== policy.tokenVerification)
        await tx.client.query(`
          UPDATE sessions SET
            admin_verified_until=CASE WHEN $1 THEN NULL ELSE admin_verified_until END,
            tokens_verified_until=CASE WHEN $2 THEN NULL ELSE tokens_verified_until END
          WHERE ($1 AND admin_verified_until IS NOT NULL) OR ($2 AND tokens_verified_until IS NOT NULL)`,
        [previous.adminReauthMinutes !== policy.adminReauthMinutes, previous.tokenVerification !== policy.tokenVerification]);
      tx.publish({type:'mfa.policy.changed',payload:{}});
      return securityPolicy(tx.client);
    });
  }
}

@SessionOnly()
@Require('account.self')
@Controller('profile/sessions')
class SessionController {
  constructor(@Inject(Sessions) private readonly sessions: Sessions) {}

  @Get() @ApiResponse(pageResultSchema(accountSessionSchema))
  list(@Req() req: ActorRequest, @ApiQuery(pageSchema) query: unknown) {
    return this.sessions.list(req.actor, query);
  }

  @Delete('others') @HttpCode(204)
  removeOthers(@Req() req: ActorRequest) {
    return this.sessions.removeAll(req.actor.id, req.actor.sessionId);
  }

  @Delete(':sessionId') @UnscopedParams('sessionId') @HttpCode(204)
  remove(@Req() req: ActorRequest, @ApiParam('sessionId', idSchema) id: string) {
    return this.sessions.remove(req.actor, id);
  }
}

@SessionOnly()
@Require('mfa.policy.manage')
@Controller('admin/security')
class SecurityPolicyController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(Sessions) private readonly sessions: Sessions,
  ) {}

  @Get() @ApiResponse(securityPolicySchema)
  policy() { return securityPolicy(this.db.pool); }

  @Put() @ApiResponse(securityPolicySchema)
  update(@ApiBody(securityPolicySchema) body: unknown) { return this.sessions.updatePolicy(body); }

  @Require('admin.users.manage')
  @Delete('users/:id/sessions') @UnscopedParams('id') @HttpCode(204)
  removeAll(@ApiParam('id', idSchema) id: string) { return this.sessions.removeAll(id); }

  @Require('admin.users.manage')
  @Post('users/:id/force-password') @UnscopedParams('id') @HttpCode(204)
  force(@ApiParam('id', idSchema) id: string) { return this.sessions.forcePassword(id); }
}

@Module({ providers: [Sessions], controllers: [SessionController, SecurityPolicyController], exports: [Sessions] })
export class SessionsModule {}
export { SessionsModule as featureModule };
