import type {Actor} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError} from '../../core';

// Called inside the settings transaction after the new rules are visible to its statements.
export async function enforceAuthenticationChange(client:PoolClient,actor:Actor) {
  const {rows:[provider]}=await client.query<{ok:boolean}>('SELECT policy_has_sso_provider() AS ok');
  if (!provider?.ok) throw new ApiError(400,'SSO_POLICY_PROVIDER_REQUIRED','Select an enabled SSO provider');
  const {rowCount:lockout}=await client.query(`SELECT FROM users u WHERE u.id=$1 AND sso_required(u.id) AND NOT EXISTS (
    SELECT FROM sessions s JOIN sso_identities i ON i.provider_id=s.sso_provider_id AND i.user_id=s.user_id
    WHERE s.user_id=u.id AND account_session_live(s) AND sso_provider_allowed(s.sso_provider_id,u.email,u.id))`,[actor.id]);
  if (lockout) throw new ApiError(409,'SSO_POLICY_ADMIN_LOCKOUT','Sign in through the selected identity provider before requiring SSO');
  await client.query('SELECT policy_limit_sessions(NULL::uuid[])');
}
