import {randomBytes} from 'node:crypto';
import type {PoolClient} from 'pg';
import {grantableOauthScopes,projectFunctionScopes} from '@taskcup/shared';
import {tokenHash} from '../../core';
export {oauthScopes} from '@taskcup/shared';

export {issuer} from '../../core/oauth-resources';
export function credential(prefix:string) {
  return prefix + '_' + randomBytes(32).toString('base64url');
}

export async function issueAccess(client:PoolClient,familyId:string,scopes:string[],access=credential('toa')) {
  await client.query('INSERT INTO oauth_access_tokens(token_hash,family_id,scopes) VALUES($1,$2,$3)',
    [tokenHash(access),familyId,scopes]);
  return {access_token:access,token_type:'Bearer' as const,expires_in:3600,scope:scopes.join(' ')};
}

// Scopes that a person declined. Declining one project feature also withdraws an earlier project:admin consent, which includes it.
export function removedScopes(requested:string[],kept:string[]) {
  const retained=grantableOauthScopes(kept);
  const removed=grantableOauthScopes(requested).filter(scope=>!retained.includes(scope));
  return removed.some(scope=>projectFunctionScopes.some(feature=>feature===scope))?[...new Set([...removed,'project:admin'])]:removed;
}

// Taken before the grant and its families, so narrowing sees every family and never waits in the opposite order.
export async function lockConsent(client:PoolClient,clientId:string,userId:string) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',['oauth.consent:'+clientId,userId]);
}

// Keep a user's accumulated consent while binding each issued family to the requested subset.
// A removed scope leaves the consent and permanently revokes the earlier families that hold it.
export async function consentGrant(client:PoolClient,clientId:string,userId:string,scopes:string[],resource?:string,
  removed:string[]=[]) {
  await lockConsent(client,clientId,userId);
  // Token exchange locks a family before its grant.
  if (removed.length) await client.query(`UPDATE oauth_families f SET revoked_at=now() FROM oauth_grants g
    WHERE g.id=f.grant_id AND g.client_id=$1 AND g.user_id=$2 AND g.resource IS NOT DISTINCT FROM $3
      AND g.revoked_at IS NULL AND f.revoked_at IS NULL AND f.scopes && $4::text[]`,[clientId,userId,resource??null,removed]);
  const {rows:[grant]} = await client.query<{id:string}>(`INSERT INTO oauth_grants(client_id,user_id,scopes,resource) VALUES($1,$2,$3,$4)
    ON CONFLICT(client_id,user_id,resource) WHERE revoked_at IS NULL DO UPDATE SET scopes=ARRAY(
      SELECT DISTINCT unnest(oauth_grants.scopes || excluded.scopes) EXCEPT SELECT unnest($5::text[])) RETURNING id`,
  [clientId,userId,scopes,resource??null,removed]);
  return grant!.id;
}
