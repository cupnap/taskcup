import {verify} from 'argon2';
import type {PoolClient} from 'pg';
import type {Actor} from '@taskcup/shared';
import {ApiError, type Database, type Transaction} from '../../core';
import {appendAudit, auditContext} from '../../core/audit';

type Budget = {kind: 'password'|'totp'|'totp-options'|'profile-options'|'passkey-options'; key: string; limit: number; minutes: number};
type AccountCredentials = {password_hash:string; email:string; name:string; sysadmin:boolean};
export const invalidCredentials = () =>
  new ApiError(401,'INVALID_CREDENTIALS','Email or password is incorrect');

export function rateLimited() {
  return new ApiError(429,'MFA_RATE_LIMITED','Too many security verification attempts');
}
export async function takeBudget(client: PoolClient, {kind,key,limit,minutes}: Budget) {
  const bucket = kind+':'+key;
  const {rows:[row]} = await client.query<{attempts:number}>(`
    INSERT INTO mfa_attempt_budgets(bucket,attempts,expires_at)
      VALUES($1,1,clock_timestamp()+$3*interval '1 minute')
    ON CONFLICT(bucket) DO UPDATE SET
      attempts=CASE WHEN mfa_attempt_budgets.expires_at<=clock_timestamp() THEN 1
        ELSE least(mfa_attempt_budgets.attempts+1,$2+1) END,
      expires_at=CASE WHEN mfa_attempt_budgets.expires_at<=clock_timestamp() THEN excluded.expires_at
        ELSE mfa_attempt_budgets.expires_at END
    RETURNING attempts`,[bucket,limit,minutes]);
  return row!.attempts <= limit;
}
export function resetBudget(client: PoolClient, kind: Budget['kind'], key: string) {
  return client.query('DELETE FROM mfa_attempt_budgets WHERE bucket=$1',[kind+':'+key]);
}

export async function accountSessionProof(client: PoolClient, actor: Actor) {
  const {rows:[session]} = await client.query<{mfa_verified:boolean}>(`
    SELECT s.mfa_verified FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.id=$1 AND s.user_id=$2 AND account_session_live(s) AND session_identity_allowed(s,u)
    FOR KEY SHARE OF s`,[actor.sessionId,actor.id]);
  return session;
}

export async function lockPasswordAccount(client: PoolClient, userId: string) {
  const {rows:[account]} = await client.query<AccountCredentials>(`
    SELECT password_hash,email,name,sysadmin FROM users WHERE id=$1 AND active AND password_hash IS NOT NULL
      AND NOT service_account FOR UPDATE`,[userId]);
  return account;
}

export async function checkAccountPassword(client: PoolClient, actor: Actor, password: string) {
  const account = await lockPasswordAccount(client,actor.id);
  if (!account || !await accountSessionProof(client,actor)) return new ApiError(401,'UNAUTHENTICATED','Sign in required');
  if (!await takeBudget(client,{kind:'password',key:actor.id,limit:5,minutes:10})) return rateLimited();
  if (!await verify(account.password_hash,password)) return invalidCredentials();
  await resetBudget(client,'password',actor.id);
  return account;
}

export async function accountProofTransaction<T>(db: Database, work: (tx: Transaction) => Promise<T|ApiError>) {
  // Refused proofs still consume the attempt budget. Audit only completed changes.
  const audit = auditContext.getStore();
  const result = await auditContext.exit(() => db.transaction(async tx => {
    const value = await work(tx);
    if (!(value instanceof ApiError) && audit) await appendAudit(tx.client,value,audit);
    return value;
  }));
  if (result instanceof ApiError) throw result;
  return result;
}

