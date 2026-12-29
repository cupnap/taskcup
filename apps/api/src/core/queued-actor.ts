import type {Actor, TokenScope} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {oauthApiScopesSql} from './oauth-resources';
import {selectablePerson} from './selectable-people';

export type QueuedCredential = {
  sessionId: string | null;
  tokenId: string | null;
  delegated: boolean;
  pluginInstallationId?: string;
  scopedProjects: string[] | null;
};

export function queueCredential(actor: Actor): QueuedCredential {
  return {
    sessionId:actor.sessionId || null,
    tokenId:actor.token?.id ?? null,
    delegated:Boolean(actor.token?.oauthClientId),
    pluginInstallationId:actor.token?.pluginInstallationId,
    scopedProjects:actor.token?.pluginProjectIds ?? null,
  };
}

type CredentialColumns = {
  actorId: string; projectId: string; tokenId: string; delegated: string; sessionId: string; installationId: string;
};

// SQL expressions come from the caller's query, never from credential data.
export function queuedActorSnapshotSql({actorId, projectId, tokenId, delegated, sessionId, installationId}: CredentialColumns) {
  return `SELECT u.sysadmin,u.service_account AS "serviceAccount",o.client_id AS "oauthClientId",
      EXISTS (SELECT FROM policy_guests WHERE user_id=u.id) AS guest,
      CASE WHEN ${projectId}::uuid IS NULL AND o.client_id IS NOT NULL THEN oauth_visible_projects(o.client_id) END AS "currentProjects",
      CASE WHEN ${delegated}::boolean THEN
        CASE WHEN o.id IS NOT NULL THEN ARRAY(SELECT unnest(o.scopes)
          INTERSECT SELECT unnest(${oauthApiScopesSql})) END
      ELSE (
        SELECT CASE WHEN p.id IS NULL THEN t.scopes ELSE ARRAY(
          SELECT unnest(t.scopes) INTERSECT SELECT jsonb_array_elements_text(p.manifest->'scopes')
          UNION SELECT 'read' WHERE cardinality(t.scopes)>0 AND jsonb_array_length(p.manifest->'scopes')>0
        ) END
        FROM api_tokens t JOIN users owner ON owner.id=t.owner_id AND ${selectablePerson('owner')}
        LEFT JOIN plugin_installations p ON p.account_id=t.owner_id
        WHERE t.id=${tokenId} AND t.revoked_at IS NULL AND t.expires_at>statement_timestamp()
          AND (t.owner_id=u.id OR (${sessionId}::uuid IS NOT NULL AND p.id=${installationId}))
          AND CASE WHEN p.id IS NULL THEN u.service_account OR sso_personal_tokens_allowed(u.id)
            ELSE p.enabled AND plugin_credential_matches(p,t.id)
              AND coalesce(${projectId}=ANY(policy_app_projects(p)),true) END
      ) END AS scopes
      FROM users u LEFT JOIN oauth_access_audiences o
        ON ${delegated}::boolean AND o.id=${tokenId} AND o.user_id=u.id
        AND (${projectId}::uuid IS NULL OR oauth_visible_projects(o.client_id) IS NULL OR ${projectId}=ANY(oauth_visible_projects(o.client_id)))
      WHERE u.id=${actorId} AND ${selectablePerson('u')} AND directory_product_allowed(u)
        AND ((${tokenId}::uuid IS NOT NULL AND ${sessionId}::uuid IS NULL) OR EXISTS (
          SELECT 1 FROM sessions s WHERE s.id=${sessionId} AND s.user_id=u.id
            AND account_session_live(s) AND CASE WHEN s.sso_provider_id IS NULL THEN sso_local_allowed(u)
              ELSE sso_provider_allowed(s.sso_provider_id,u.email,u.id) END
        ))`;
}

export async function currentQueuedActor(
  client: Pick<PoolClient,'query'>, actorId: string, projectId: string | null, credential: QueuedCredential,
): Promise<Actor | null> {
  const {rows:[row]} = await client.query<{
    sysadmin:boolean; guest:boolean; serviceAccount:boolean; scopes:TokenScope[] | null; oauthClientId:string|null; currentProjects:string[]|null;
  }>(
    queuedActorSnapshotSql({actorId:'$1', projectId:'$2', tokenId:'$3', delegated:'$4', sessionId:'$5', installationId:'$6'}),
    [actorId,projectId,credential.tokenId,credential.delegated,credential.sessionId,credential.pluginInstallationId ?? null],
  );
  if (!row || (credential.tokenId && !row.scopes)) return null;
  const {scopes,sysadmin,guest,serviceAccount,oauthClientId,currentProjects} = row;
  const issuedProjects=credential.scopedProjects;
  const scopedProjects=currentProjects ? issuedProjects?.filter(id=>currentProjects.includes(id)) ?? currentProjects : issuedProjects;
  return {
    id:actorId,sysadmin,guest,sessionId:credential.sessionId ?? '',
    ...(credential.tokenId && scopes && {token:{
      id:credential.tokenId,scopes,serviceAccount,pluginProjectIds:scopedProjects,
      oauthClientId:oauthClientId ?? undefined, pluginInstallationId:credential.pluginInstallationId,
    }}),
  };
}
