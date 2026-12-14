import {tokenScopeSchema, type Action, type Actor} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, type ActorRequest} from '../../core';
import {clientAddress} from '../../core/client-address';
import {apiResource, issuer} from '../../core/oauth-resources';
import type {QueuedCredential} from '../../core/queued-actor';
import {selectablePerson} from '../../core/selectable-people';

const sameList = (left: readonly string[] | null | undefined, right: readonly string[] | null | undefined) =>
  left == null ? right == null : right != null && left.length === right.length
    && left.every(value => right.includes(value));

export function sameExportAuthority(previous: Actor, current: Actor) {
  return previous.guest === current.guest && previous.sysadmin === current.sysadmin
    && previous.readProjectId === current.readProjectId
    && sameList(previous.directoryActions, current.directoryActions)
    && sameList(previous.token?.scopes, current.token?.scopes)
    && sameList(previous.token?.pluginProjectIds, current.token?.pluginProjectIds)
    && sameList(previous.token?.oauthScopes, current.token?.oauthScopes);
}

// Rendering can outlive a session or bearer token. Resolve the same credential
// again using current database state just before sending any file bytes.
export async function requireLiveExportActor(access: AccessService, request: ActorRequest, action: Action) {
  const supplied = request.actor;
  const plugin = request.get('x-taskcup-plugin');
  const authorization = request.get('authorization');
  const cookie = request.get('cookie');
  const currentCredential = () => {
    if (supplied.anonymous) return access.authenticateVisitor();
    if (plugin !== undefined)
      return access.authenticatePlugin(cookie, plugin, request.get('x-taskcup-plugin-grant'), false);
    if (authorization !== undefined && supplied.token)
      return clientAddress(request).then(ip => access.authenticateBearer(authorization, ip));
    return access.authenticate(cookie, false);
  };
  const live = await currentCredential();
  if (!live || live.id !== supplied.id || live.sessionId !== supplied.sessionId || live.token?.id !== supplied.token?.id)
    throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in required');
  const context = request.scope ?? {};
  if (!sameExportAuthority(supplied, live) || !await access.can(live, action, context, undefined, 'read'))
    throw new ApiError(403, 'FORBIDDEN', 'Export permission changed');
}

export async function queuedExportActor(client: Pick<PoolClient, 'query'>, id: string, credential: QueuedCredential) {
  const {sessionId, tokenId, delegated} = credential;
  const {rows: [current]} = await client.query<Actor>(`
    SELECT u.id,u.sysadmin,localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language,
      directory_actions(u) AS "directoryActions",
      coalesce(s.id::text,'') AS "sessionId",EXISTS(SELECT FROM policy_guests g WHERE g.user_id=u.id) AS guest,
      CASE WHEN o.id IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
        'id',o.id,'oauthClientId',o.client_id,'oauthGrantId',o.grant_id,'oauthScopes',o.scopes,
        'serviceAccount',u.service_account,'pluginProjectIds',oauth_visible_projects(o.client_id),
        'scopes',ARRAY(SELECT unnest(o.scopes) INTERSECT SELECT unnest($5::text[]))
      )) WHEN t.id IS NOT NULL THEN jsonb_build_object('id',t.id,'scopes',t.scopes,'serviceAccount',u.service_account)
      END AS token
    FROM users u
    LEFT JOIN sessions s ON s.id=$2 AND s.user_id=u.id AND account_session_live(s) AND session_identity_allowed(s,u)
    LEFT JOIN oauth_access_audiences o ON $4 AND o.id=$3 AND o.user_id=u.id AND coalesce(o.resource,$6)=ANY($7::text[])
    LEFT JOIN api_tokens t ON NOT $4 AND t.id=$3 AND t.owner_id=u.id AND t.revoked_at IS NULL
      AND t.expires_at>statement_timestamp()
      AND (u.service_account OR sso_personal_tokens_allowed(u.id))
      AND NOT EXISTS (SELECT FROM plugin_installations p WHERE p.account_id=u.id)
    WHERE u.id=$1 AND ${selectablePerson('u')} AND directory_product_allowed(u)
      AND (($3::uuid IS NULL AND NOT u.service_account AND s.id IS NOT NULL) OR o.id IS NOT NULL OR t.id IS NOT NULL)`,
  [id, sessionId, tokenId, delegated, tokenScopeSchema.options, issuer(), [issuer(), apiResource()]]);
  if (!current) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in required');
  return {...current, token: current.token ?? undefined};
}
