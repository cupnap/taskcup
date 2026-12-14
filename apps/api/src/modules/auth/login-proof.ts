import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import type {PoolClient} from 'pg';
import type {z} from 'zod';
import {captchaSchema, loginProofSaltPattern, meetsLoginProof, type CaptchaChallenge} from '@taskcup/shared';
import {ApiError, Database} from '../../core';
import {securityPolicy} from '../sessions';
import {loginProofSecret, SecretKeys, SecretStore} from '../secrets';

export const loginProofBaseBits = 21;
export const loginProofMaxLevel = 5;
const lifetimeMs = 10 * 60_000;
const issueLimit = 30;

export type LoginProofBinding = {bucket: string; address: string};
export type LoginFailures = {pair: number; address: number};

// One extra bit doubles the expected work: a failed pair adds a level, and an address adds one per four requests.
export function loginProofBits(after: number, failures: LoginFailures) {
  const level = Math.max(failures.pair - after, Math.floor((failures.address - 2 * after) / 4));
  return loginProofBaseBits + Math.min(loginProofMaxLevel, Math.max(0, level));
}

export function signLoginProof(key: string, binding: LoginProofBinding, salt: string, difficulty: number, expires: number) {
  const fields = salt + '.' + difficulty + '.' + expires;
  const mac = createHmac('sha256', key)
    .update(['login-proof', binding.bucket, binding.address, fields].join('\0'))
    .digest('base64url');
  return fields + '.' + mac;
}

async function proofKey(client: Pick<PoolClient, 'query'>) {
  const key=await new SecretStore(new SecretKeys()).read(client,loginProofSecret);
  if (!key) throw Error('Login proof key is missing');
  return key;
}

export async function loginFailures(client: Pick<PoolClient, 'query'>, pairBucket: string, addressBucket: string): Promise<LoginFailures> {
  const {rows} = await client.query<{bucket: string; attempts: number}>(`
    SELECT bucket,attempts FROM login_limits WHERE bucket=ANY($1::text[]) AND expires_at>statement_timestamp()`,
  [[pairBucket, addressBucket]]);
  const attempts = (bucket: string) => rows.find(row => row.bucket === bucket)?.attempts ?? 0;
  return {pair: attempts(pairBucket), address: attempts(addressBucket)};
}

export async function issueLoginProof(
  db: Database, binding: LoginProofBinding, buckets?: {pair: string; address: string},
): Promise<CaptchaChallenge> {
  const issued = await db.transaction(async ({client}) => {
    await client.query('DELETE FROM account_login_proofs WHERE expires_at<=statement_timestamp()');
    const {rows: [rate]} = await client.query<{attempts: number}>(`
      INSERT INTO login_limits(bucket,attempts,expires_at)
      VALUES ($1,1,statement_timestamp()+interval '15 minutes')
      ON CONFLICT(bucket) DO UPDATE SET
        attempts=CASE WHEN login_limits.expires_at<=statement_timestamp() THEN 1 ELSE least(login_limits.attempts+1,1000) END,
        expires_at=CASE WHEN login_limits.expires_at<=statement_timestamp() THEN excluded.expires_at ELSE login_limits.expires_at END
      RETURNING attempts`,
    ['captcha:' + binding.address]);
    if (rate!.attempts > issueLimit) return undefined;
    const difficulty = buckets
      ? loginProofBits((await securityPolicy(client)).captchaAfter, await loginFailures(client, buckets.pair, buckets.address))
      : loginProofBaseBits;
    const salt = randomBytes(16).toString('hex');
    const expires = Date.now() + lifetimeMs;
    return {challenge: signLoginProof(await proofKey(client), binding, salt, difficulty, expires), salt, difficulty,
      expiresAt: new Date(expires).toISOString()};
  });
  if (!issued) throw new ApiError(429, 'RATE_LIMITED', 'Too many verification requests');
  return issued;
}

export async function consumeLoginProof(
  client: Pick<PoolClient, 'query'>, binding: LoginProofBinding, required: number, input?: z.infer<typeof captchaSchema>,
) {
  const [salt, bits, expiresText, mac, ...rest] = input?.challenge.split('.') ?? [];
  if (!input || !salt || !bits || !expiresText || !mac || rest.length || !loginProofSaltPattern.test(salt)
    || !/^[1-9][0-9]?$/.test(bits) || !/^[1-9][0-9]{0,14}$/.test(expiresText)) return false;
  const difficulty = Number(bits);
  const expires = Number(expiresText);
  const expected = Buffer.from(signLoginProof(await proofKey(client), binding, salt, difficulty, expires));
  const received = Buffer.from(input.challenge);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return false;
  if (expires <= Date.now() || difficulty < required) return false;
  if (!meetsLoginProof(createHash('sha256').update(salt + ':' + input.nonce).digest().readUInt32BE(0), difficulty)) return false;
  const spent = await client.query(`
    INSERT INTO account_login_proofs(salt,expires_at) VALUES ($1,to_timestamp($2::double precision/1000))
    ON CONFLICT(salt) DO NOTHING`, [salt, expires]);
  return spent.rowCount === 1;
}
