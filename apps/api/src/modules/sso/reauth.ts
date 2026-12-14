import {z} from 'zod';
import type {Actor} from '@taskcup/shared';
import type {AccessService,Database} from '../../core';
import {appendAudit} from '../../core/audit';
import {rejected,type FederationClaims,type Provider} from './federation';
import {samlClockSkewMs} from './saml-config';
import {socialAccess} from './social';

export const reauthInput = z.object({
  returnTo:z.string().max(2048).regex(/^\/(?![\/\\])[^\\\u0000-\u0020\u007f]*$/).default('/admin/sso'),
}).strict().optional();

export type Reauthentication = {userId:string;sessionId:string;startedAt:number;returnTo:string};

export async function beginReauthentication(db:Database,provider:Provider,actor:Actor,returnTo:string):Promise<Reauthentication> {
  const {rowCount} = await db.pool.query(`
    SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.id=$1 AND u.id=$2 AND s.sso_provider_id=$3 AND u.status='active' AND NOT u.service_account
      AND account_session_live(s) AND sso_provider_allowed(s.sso_provider_id,u.email,u.id)`,[actor.sessionId,actor.id,provider.id]);
  if (!rowCount) throw rejected();
  return {userId:actor.id,sessionId:actor.sessionId,startedAt:Date.now(),returnTo};
}

export async function completeReauthentication(db:Database,access:AccessService,provider:Provider,pending:Reauthentication,
  claims:FederationClaims,authenticatedAt:number) {
  const now = Date.now();
  const samlSkew = provider.protocol==='saml' ? samlClockSkewMs(provider.config) : undefined;
  // Both protocols can truncate authentication time to whole seconds.
  if (!Number.isFinite(authenticatedAt) || authenticatedAt<Math.floor(pending.startedAt/1000)*1000-(samlSkew ?? 0) ||
      authenticatedAt>now+(samlSkew ?? 60_000)) throw rejected();
  await db.transaction(async ({client})=>{
    const live = await client.query('SELECT 1 FROM sso_providers WHERE id=$1 AND revision=$2 AND enabled FOR SHARE',
      [provider.id,provider.revision]);
    if (!live.rowCount) throw rejected();
    const {rows:[account]} = await client.query<{id:string;sysadmin:boolean;managed:boolean}>(`
      SELECT u.id,u.sysadmin,EXISTS(SELECT FROM sso_domains WHERE name=split_part(u.email,'@',2)
        AND verified_at IS NOT NULL AND provider_id=$2) AS managed
      FROM users u JOIN sso_identities i ON i.user_id=u.id
      WHERE u.id=$1 AND i.provider_id=$2 AND i.subject=$3 AND u.email=$4
        AND u.status='active' AND NOT u.service_account FOR UPDATE OF u`,
    [pending.userId,provider.id,claims.subject,claims.email]);
    if (!account || !socialAccess(provider.config,claims,account.managed).allowed ||
      !await access.can({id:account.id,sysadmin:account.sysadmin,sessionId:pending.sessionId},'mfa.admin.verify',{},client))
      throw rejected();
    const updated = await client.query(`
      UPDATE sessions s SET admin_verified_until=clock_timestamp() +
        (CASE WHEN p.admin_reauth_minutes>0 THEN p.admin_reauth_minutes ELSE 5 END) * interval '1 minute'
      FROM account_security_policy p,users u
      WHERE s.id=$1 AND s.user_id=$2 AND u.id=s.user_id AND s.sso_provider_id=$3
        AND account_session_live(s,p) AND sso_provider_allowed(s.sso_provider_id,u.email,u.id)`,
    [pending.sessionId,pending.userId,provider.id]);
    if (!updated.rowCount) throw rejected();
    await appendAudit(client,{id:provider.id},{action:'mfa.admin.verify',via:'session',actorId:pending.userId,credentialId:null,
      projectId:null,objectId:provider.id,ip:null,userAgent:'other',details:{method:'SSO',route:'/auth/admin/verify'}});
  });
}
