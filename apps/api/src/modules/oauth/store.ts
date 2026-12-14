import {randomBytes} from 'node:crypto';
import type {PoolClient} from 'pg';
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

// Keep a user's accumulated consent while binding each issued family to the requested subset.
export async function consentGrant(client:PoolClient,clientId:string,userId:string,scopes:string[],resource?:string) {
  const {rows:[grant]} = await client.query<{id:string}>(`INSERT INTO oauth_grants(client_id,user_id,scopes,resource) VALUES($1,$2,$3,$4)
    ON CONFLICT(client_id,user_id,resource) WHERE revoked_at IS NULL DO UPDATE SET scopes=ARRAY(
      SELECT DISTINCT unnest(oauth_grants.scopes || excluded.scopes)) RETURNING id`,[clientId,userId,scopes,resource??null]);
  return grant!.id;
}
