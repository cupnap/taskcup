import {argon2id, hash, verify} from 'argon2';
import {ZxcvbnFactory} from '@zxcvbn-ts/core';
import * as common from '@zxcvbn-ts/language-common';
import * as english from '@zxcvbn-ts/language-en';
import * as russian from '@zxcvbn-ts/language-ru';
import {randomBytes} from 'node:crypto';
import {ApiError, tokenHash, type Transaction} from '../../core';
import {securityPolicy} from './policy';

const estimator = new ZxcvbnFactory({
  dictionary: {...common.dictionary, ...english.dictionary, ...russian.dictionary},
  graphs: common.adjacencyGraphs,
  translations: english.translations,
});

export const hashPassword = (password: string) => hash(password, {type: argon2id});

export async function validatePassword(tx: Transaction, password: string, userId?: string) {
  const {passwordMinLength, passwordMinScore, passwordHistory} = await securityPolicy(tx.client,true);
  const {rows: [person]} = userId
    ? await tx.client.query<{email: string; name: string; password_hash: string | null; min_length: number|null}>(
        'SELECT email,name,password_hash,(SELECT password_length FROM policy_account_requirements($1)) AS min_length FROM users WHERE id=$1', [userId])
    : {rows: []};
  const inputs = person ? [person.email, ...person.email.split('@'), ...person.name.split(/\s+/)] : [];
  if (Array.from(password).length < Math.max(passwordMinLength,person?.min_length ?? 0) ||
      (passwordMinScore > 0 && estimator.check(password, inputs).score < passwordMinScore))
    throw new ApiError(400, 'PASSWORD_POLICY', 'Password does not meet the account security policy');
  if (!passwordHistory || !person?.password_hash) return;
  const previous = await tx.client.query<{password_hash: string}>(
    'SELECT password_hash FROM account_password_history WHERE user_id=$1 ORDER BY id DESC LIMIT $2',
    [userId, passwordHistory - 1],
  );
  for (const previousHash of [person.password_hash, ...previous.rows.map(row => row.password_hash)]) {
    if (await verify(previousHash, password))
      throw new ApiError(400, 'PASSWORD_REUSED', 'Choose a password you have not used recently');
  }
}

// The caller holds the user row lock until all credential changes commit.
export async function installPassword(tx: Transaction, userId: string, password: string) {
  await validatePassword(tx, password, userId);
  await tx.client.query(`
    INSERT INTO account_password_history(user_id,password_hash)
    SELECT id,password_hash FROM users WHERE id=$1 AND password_hash IS NOT NULL`, [userId]);
  await tx.client.query(
    `DELETE FROM account_password_history WHERE user_id=$1 AND id NOT IN (
      SELECT id FROM account_password_history WHERE user_id=$1 ORDER BY id DESC LIMIT 10)`, [userId],
  );
  await tx.client.query(`
    UPDATE users SET password_hash=$2,password_changed_at=statement_timestamp(),
      password_renewal_required=false WHERE id=$1`, [userId, await hashPassword(password)]);
  await tx.client.query('DELETE FROM account_password_renewals WHERE user_id=$1', [userId]);
  tx.publish({type: 'mfa.security.notice', payload: {userId, kind: 'password-changed'}});
}

export async function passwordRenewal(tx: Transaction, userId: string, maxAgeDays: number) {
  const {rows: [user]} = await tx.client.query<{required: boolean; session_generation: string}>(`
    SELECT u.session_generation,
      u.password_renewal_required OR (($2::int>0) AND
        u.password_changed_at+$2*interval '24 hours'<=statement_timestamp()) AS required
    FROM users u WHERE u.id=$1`, [userId,maxAgeDays]);
  if (!user?.required) return null;
  const ticket = randomBytes(32).toString('hex');
  await tx.client.query(`
    INSERT INTO account_password_renewals(token_hash,user_id,session_generation) VALUES($1,$2,$3)
    ON CONFLICT(user_id) DO UPDATE SET token_hash=excluded.token_hash,session_generation=excluded.session_generation,
      expires_at=excluded.expires_at`, [tokenHash(ticket),userId,user.session_generation]);
  return {step: 'password' as const, ticket};
}
