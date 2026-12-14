import {Inject, Injectable} from '@nestjs/common';
import {randomBytes} from 'node:crypto';
import type {PoolClient} from 'pg';
import {ApiError, Database, tokenHash, type Transaction} from '../../core';
import {Retention} from '../../core/retention';

export type FactorPurpose = 'totp-login'|'totp-enroll'|'totp-setup'|'passkey-register'|'passkey-login'|'passkey-password';
export type FactorChallenge = {sso_provider_id: string|null; directory_source_id:string|null; directory_revision:number|null; purpose: FactorPurpose; challenge: string|null; passkey_name: string|null; remember: boolean};

export function invalidChallenge() {
  return new ApiError(404,'MFA_CHALLENGE_INVALID','The security challenge is invalid or expired');
}
export async function createChallenge(
  tx: Transaction,
  purpose: FactorPurpose,
  input: {userId?: string; sessionId?: string; remember?: boolean; challenge?: string; name?: string},
) {
  const ticket = randomBytes(32).toString('hex');
  if (input.userId) {
    await tx.client.query(`
      INSERT INTO mfa_factor_challenges(token_hash,purpose,user_id,session_id,password_changed_at,session_generation,
        remember,challenge,passkey_name)
      SELECT $1,$2,id,$4,password_changed_at,session_generation,$5,$6,$7 FROM users WHERE id=$3`,
    [tokenHash(ticket),purpose,input.userId,input.sessionId ?? null,input.remember ?? false,input.challenge ?? null,input.name ?? null]);
  } else {
    await tx.client.query(`
      INSERT INTO mfa_factor_challenges(token_hash,purpose,remember,challenge) VALUES($1,$2,$3,$4)`,
    [tokenHash(ticket),purpose,input.remember ?? false,input.challenge ?? null]);
  }
  return ticket;
}

export async function challengeOwner(client: PoolClient, ticket: string, purposes: FactorPurpose[]) {
  const {rows:[row]} = await client.query<{user_id:string}>(`
    SELECT user_id FROM mfa_factor_challenges WHERE token_hash=$1 AND purpose=ANY($2::text[])
      AND expires_at>clock_timestamp()`,[tokenHash(ticket),purposes]);
  return row?.user_id;
}

export async function accountChallenge(
  client: PoolClient, userId: string, sessionId: string|null, ticket: string, purposes: FactorPurpose[],
) {
  const {rows:[row]} = await client.query<FactorChallenge>(`
    SELECT c.sso_provider_id,c.directory_source_id,c.directory_revision,c.purpose,c.challenge,c.passkey_name,c.remember FROM mfa_factor_challenges c
    JOIN users u ON u.id=c.user_id AND c.password_changed_at=u.password_changed_at
      AND c.session_generation=u.session_generation
    WHERE c.token_hash=$1 AND c.purpose=ANY($4::text[]) AND c.user_id=$2
      AND (c.sso_provider_id IS NULL OR (sso_provider_allowed(c.sso_provider_id,u.email,u.id) AND EXISTS
        (SELECT 1 FROM sso_providers p WHERE p.id=c.sso_provider_id AND p.revision=c.sso_revision FOR SHARE)))
      AND (c.directory_source_id IS NULL OR (directory_login_allowed(c.directory_source_id,u.id,c.directory_revision) AND EXISTS
        (SELECT FROM directory_sync_sources s WHERE s.id=c.directory_source_id AND s.revision=c.directory_revision AND s.enabled FOR SHARE)))
      AND c.session_id IS NOT DISTINCT FROM $3::uuid AND c.expires_at>clock_timestamp()
    FOR UPDATE OF c`,[tokenHash(ticket),userId,sessionId,purposes]);
  return row;
}

export async function takeAnonymousPasskeyChallenge(client: PoolClient, ticket: string) {
  const {rows:[row]} = await client.query<Pick<FactorChallenge,'challenge'|'remember'|'sso_provider_id'|'directory_source_id'|'directory_revision'>>(`
    DELETE FROM mfa_factor_challenges WHERE token_hash=$1 AND purpose='passkey-login' AND expires_at>clock_timestamp()
    RETURNING challenge,remember,sso_provider_id,directory_source_id,directory_revision`,[tokenHash(ticket)]);
  return row;
}
export async function consumeChallenge(client: PoolClient, ticket: string) {
  await client.query('DELETE FROM mfa_factor_challenges WHERE token_hash=$1',[tokenHash(ticket)]);
}

@Injectable()
export class FactorRetention extends Retention {
  constructor(@Inject(Database) private readonly db: Database) { super(); }

  async purge() {
    const expired = await this.db.pool.query(`
      WITH old AS (SELECT token_hash FROM mfa_factor_challenges WHERE expires_at<=clock_timestamp()
        ORDER BY expires_at,token_hash LIMIT 1000 FOR UPDATE SKIP LOCKED)
      DELETE FROM mfa_factor_challenges c USING old WHERE c.token_hash=old.token_hash`);
    const budgets = await this.db.pool.query(`
      WITH old AS (SELECT bucket FROM mfa_attempt_budgets WHERE expires_at<=clock_timestamp()
        ORDER BY expires_at,bucket LIMIT 1000 FOR UPDATE SKIP LOCKED)
      DELETE FROM mfa_attempt_budgets b USING old WHERE b.bucket=old.bucket`);
    return Math.max(expired.rowCount ?? 0,budgets.rowCount ?? 0);
  }
}
