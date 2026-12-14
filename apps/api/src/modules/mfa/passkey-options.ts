import {generateAuthenticationOptions, type AuthenticatorTransportFuture} from '@simplewebauthn/server';
import type {PoolClient} from 'pg';
import type {Transaction} from '../../core';
import {createChallenge} from './challenges';

export function relyingParty() {
  const url = new URL(process.env.APP_ORIGIN ?? 'http://localhost:5173');
  return {expectedOrigin:url.origin,expectedRPID:url.hostname};
}

export async function hasPasskey(client: PoolClient, userId: string) {
  return !!(await client.query('SELECT 1 FROM mfa_passkeys WHERE user_id=$1 LIMIT 1',[userId])).rowCount;
}

export async function passkeyOptions(tx: Transaction, remember?: boolean, userId?: string) {
  const credentials = userId ? await tx.client.query<{credential_id:string;transports:AuthenticatorTransportFuture[]|null}>(
    'SELECT credential_id,transports FROM mfa_passkeys WHERE user_id=$1 ORDER BY id',[userId],
  ) : undefined;
  const options = await generateAuthenticationOptions({
    rpID:relyingParty().expectedRPID,userVerification:'required',
    allowCredentials:credentials?.rows.map(row=>({id:row.credential_id,transports:row.transports ?? undefined})),
  });
  const ticket = await createChallenge(tx,userId ? 'passkey-password' : 'passkey-login',{
    userId,remember,challenge:options.challenge,
  });
  return {ticket,options};
}
