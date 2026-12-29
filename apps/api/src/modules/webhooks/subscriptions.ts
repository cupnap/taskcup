import {registeredPerson, selectablePerson} from '../../core/selectable-people';
import { Inject, Injectable } from '@nestjs/common';
import {
  systemDirectoryWebhookAction,systemWebhookAction,type Actor, type WebhookCreate, type WebhookPatch, type WebhookSubscription,
  type WebhookTransport,
} from '@taskcup/shared';
import { randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AccessService, ApiError, Database } from '../../core';
import { siteOutbound } from '../../core/outbound';
import { byName, queryPage } from '../../core/pagination';
import { lockStoredQueryFields, possibleStoredFieldReferences, QueryService, registerStoredQueryDependencies } from '../query';
import { SecretStore } from '../secrets';
import {oauthApiScopesSql} from '../../core/oauth-resources';
import {oauthWebhookGap,oauthWebhookLive,oauthWebhookReconnect} from './oauth-lease';

type Connection = Pick<PoolClient, 'query'>;
export type WebhookScope = string | null;
export type SubscriptionRecord = WebhookSubscription & {revision: string; oauthTrigger?: 'issueTransitioned'|'versionCreated'|null};
export const missingWebhook = () => new ApiError(404, 'NOT_FOUND', 'Webhook not found');
const newSecret = () => 'whsec_' + randomBytes(32).toString('base64url');
export function requireMutable(item:WebhookSubscription) {
  if (item.oauthManaged) throw new ApiError(409,'WEBHOOK_OAUTH_MANAGED','This webhook is managed by its OAuth application');
  if (item.pluginKey) {
    const pluginUrl='/admin/plugins?plugin='+encodeURIComponent(item.pluginKey);
    throw new ApiError(409,'WEBHOOK_PLUGIN_MANAGED',
      {template: 'This subscription is managed by its plugin at {value}', value: pluginUrl}, {pluginUrl});
  }
}
export const webhookSecret = (id: string, previous = false) => ({
  namespace: 'webhook', reference: previous ? id + ':previous' : id,
});
export const webhookEndpoint = (id:string) => ({namespace:'webhook.endpoint',reference:id});
function publicUrl(url:string,transport:WebhookTransport) {
  return transport==='webhook' ? url : new URL(url).origin;
}
function requireTransport(transport:WebhookTransport,scope:WebhookScope,events:WebhookCreate['events'],tql:string,plugin?:string) {
  if (transport!=='webhook' && (scope!==null || plugin || tql || events.length!==1 || events[0]!=='security-detect.alert.changed'))
    throw new ApiError(400,'WEBHOOK_CHAT_SCOPE','Chat endpoints require the security alert event in a system webhook');
}

const visibleSubscription = `(deleted_at IS NULL OR (oauth_grant_id IS NOT NULL AND oauth_gap_since IS NOT NULL))`;
const columns = `id,project_id AS "projectId",owner_id AS "ownerId",actor_id AS "actorId",
  name,CASE WHEN deleted_at IS NULL THEN url ELSE split_part(url,'/',1)||'//'||split_part(url,'/',3) END AS url,
  events,tql,state,state='active' AS enabled,pause_reason AS "pauseReason",deleted_at IS NULL AS "secretConfigured",
  previous_secret_until AS "previousSecretUntil",created_at AS "createdAt",updated_at AS "updatedAt",
  failure_since AS "failureSince",last_success_at AS "lastSuccessAt",last_failure_at AS "lastFailureAt",
  transport,exclude_body AS "excludeBody",revision::text AS version,oauth_expires_at AS "oauthExpiresAt",(oauth_grant_id IS NOT NULL) AS "oauthManaged",
  oauth_auto_renew AS "oauthAutoRenew",${oauthWebhookGap} AS "oauthDeliveryGapSince",
  ${oauthWebhookReconnect} AS "oauthReconnectRequired",deleted_at IS NOT NULL AS "oauthDetached",
  (SELECT p.key FROM plugin_installations p WHERE p.id=plugin_installation_id) AS "pluginKey"`;

async function record(client: Connection, projectId: WebhookScope, id: string, lock: boolean) {
  const {rows:[row]} = await client.query<SubscriptionRecord>(
    `SELECT ${columns},revision FROM webhook_subscriptions WHERE id=$1 AND project_id IS NOT DISTINCT FROM $2::uuid
      AND ${lock ? 'deleted_at IS NULL FOR UPDATE' : visibleSubscription}`,
    [id, projectId],
  );
  if (!row) throw missingWebhook();
  return row;
}

// These service methods are also used by modules which register project subscriptions for service accounts.
@Injectable()
export class WebhookSubscriptions {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(SecretStore) private readonly secrets: SecretStore,
    @Inject(QueryService) private readonly query: QueryService,
  ) {}

  async authorize(actor: Actor, projectId: WebhookScope, db: Connection = this.db.pool, write = false) {
    if (projectId) {
      await this.access.requireProject(actor, 'webhook.project.manage', projectId, db, undefined, write ? 'write' : 'read');
    } else if (!await this.access.can(actor, 'webhook.manage', {}, db, write ? 'write' : 'read')) {
      throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
    }
  }

  async loadActor(db: Connection, id: string) {
    const {rows:[actor]} = await db.query<Actor & {serviceAccount: boolean}>(
      `SELECT u.id,u.sysadmin,u.service_account AS "serviceAccount",'' AS "sessionId",
        CASE WHEN p.id IS NOT NULL THEN jsonb_build_object('id',p.token_id,'pluginKey',p.key,'pluginInstallationId',p.id,
          'pluginProjectIds',policy_app_projects(p),'scopes',p.manifest->'scopes','serviceAccount',true) END AS token
        FROM users u LEFT JOIN plugin_installations p ON p.account_id=u.id
        WHERE u.id=$1 AND ${selectablePerson('u')} AND (p.id IS NULL OR p.enabled)`, [id],
    );
    return actor ?? null;
  }

  async resolveDeliveryActor(db: Connection, projectId: WebhookScope, ownerId: string, actorId: string, oauthHookId?:string) {
    if (oauthHookId && projectId) {
      const {rows:[actor]}=await db.query<Actor>(`SELECT g.user_id AS id,g.sysadmin,
          localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language,g.guest,'' AS "sessionId",
        jsonb_strip_nulls(jsonb_build_object('id',g.id,'oauthGrantId',g.id,'oauthClientId',g.client_id,'serviceAccount',g.service_account,
          'oauthScopes',ARRAY['manage:webhook','read'],'scopes',ARRAY['read'],'pluginProjectIds',oauth_visible_projects(g.client_id))) AS token
        FROM webhook_subscriptions s JOIN oauth_live_grants g ON g.id=s.oauth_grant_id JOIN users u ON u.id=g.user_id
        WHERE s.id=$1 AND g.user_id=$2 AND s.project_id=$3 AND ${oauthWebhookLive}
          AND 'manage:webhook'=ANY(g.scopes) AND g.scopes && ${oauthApiScopesSql}`,
        [oauthHookId,ownerId,projectId]);
      if (actor && await this.access.can(actor,'oauth.webhooks',{projectId},db,'read') &&
          await this.access.can(actor,'project.view',{projectId},db,'read')) return {actor};
      return {reason:'owner_access'} as const;
    }
    const owner = await this.loadActor(db, ownerId);
    if (!owner || !await this.access.can(owner, projectId ? 'webhook.project.manage' : 'webhook.manage',
      projectId ? {projectId} : {}, db, 'read')) return {reason: 'owner_access'} as const;
    const actor = actorId === ownerId ? owner : await this.loadActor(db, actorId);
    if (!actor || (actorId !== ownerId && !actor.serviceAccount)) return {reason: 'actor_access'} as const;
    // Pause on loss of the subscription's underlying grant. Data rules instead filter
    // each projected delivery, including retries, so an exception can admit future events.
    const principal = actor.token?.pluginInstallationId ? {...actor,token:{...actor.token,pluginProjectIds:undefined}} : actor;
    if (projectId && !await this.access.can(principal, 'project.view', {projectId}, db, 'read'))
      return {reason: 'actor_access'} as const;
    if (!projectId && actor.serviceAccount) {
      const visible = this.access.accessibleProjects(principal, 'project.view', 'read');
      if (!(await db.query(`SELECT 1 FROM (${visible.sql}) p LIMIT 1`, visible.values)).rowCount)
        return {reason: 'actor_access'} as const;
    }
    return {actor};
  }

  private async authorizeActorAssignment(actor: Actor, actorId: string, db: Connection = this.db.pool) {
    if (actorId === actor.id) return;
    if (!await this.access.can(actor, 'tokens.accounts', {}, db, 'write'))
      throw new ApiError(403, 'WEBHOOK_ACTOR_FORBIDDEN', 'Service account administration is required to assign this delivery actor');
    if (!(await db.query(`SELECT FROM users WHERE id=$1 AND ${registeredPerson('users')}`,[actorId])).rowCount)
      throw new ApiError(404, 'NOT_FOUND', 'Delivery actor not found');
  }

  private async validateSystemEvents(db:Connection, projectId:WebhookScope, events:WebhookCreate['events'], actorId:string) {
    const actions = new Set(events.flatMap(event => systemWebhookAction(event) ?? []));
    const screens = events.includes('screens.catalogue.changed');
    const directory = new Set(events.flatMap(event => systemDirectoryWebhookAction(event) ?? []));
    const resolvesAccess = events.includes('access-requests.resolved');
    if (resolvesAccess && !projectId)
      throw new ApiError(400,'WEBHOOK_EVENT_SCOPE','Access request resolutions require a project webhook');
    if (screens && projectId)
      throw new ApiError(400,'WEBHOOK_EVENT_SCOPE','Screen catalogue events require a system webhook');
    const chatProject = events.includes('chat.subscription.changed') && projectId;
    const mailProject = events.includes('mail.project-template.changed') && projectId;
    const notificationProject = events.includes('notification.scheme.changed') && projectId;
    const needsSystem = actions.size > 0 || directory.size > 0;
    if (!needsSystem && !resolvesAccess && !chatProject && !notificationProject && !mailProject) return;
    if (needsSystem && projectId) throw new ApiError(400,'WEBHOOK_EVENT_SCOPE','Security events require a system webhook');
    const deliveryActor = await this.loadActor(db,actorId);
    if (!deliveryActor) throw new ApiError(403,'WEBHOOK_ACTOR_FORBIDDEN','Delivery actor cannot read security events');
    for (const action of actions)
      if (!await this.access.can(deliveryActor,action,{},db,'read'))
        throw new ApiError(403,'WEBHOOK_ACTOR_FORBIDDEN','Delivery actor cannot read security events');
    for (const grant of directory)
      if (!await this.access.can(deliveryActor, grant, {}, db, 'read'))
        throw new ApiError(403,'WEBHOOK_ACTOR_FORBIDDEN','Delivery actor cannot read directory events');
    if (resolvesAccess && !await this.access.can(deliveryActor, 'project.members.manage', {projectId: projectId!}, db, 'read'))
      throw new ApiError(403,'WEBHOOK_ACTOR_FORBIDDEN','Delivery actor cannot read access requests');
    if (chatProject && !await this.access.can(deliveryActor, 'chat.manage', {projectId: chatProject}, db, 'read'))
      throw new ApiError(403,'WEBHOOK_ACTOR_FORBIDDEN','Delivery actor cannot read chat subscriptions');
    if (mailProject && !await this.access.can(deliveryActor, 'mail.manage', {projectId:mailProject}, db, 'read'))
      throw new ApiError(403,'WEBHOOK_ACTOR_FORBIDDEN','Delivery actor cannot read project email templates');
    if (notificationProject && !await this.access.can(deliveryActor, 'notification.manage', {projectId: notificationProject}, db, 'read'))
      throw new ApiError(403,'WEBHOOK_ACTOR_FORBIDDEN','Delivery actor cannot read notification schemes');
  }

  private async validateActor(owner: Actor, projectId: WebhookScope, actorId: string, tql: string) {
    const actor = await this.resolveDeliveryActor(this.db.pool, projectId, owner.id, actorId);
    if (!actor.actor) throw new ApiError(422, 'WEBHOOK_ACTOR_UNAVAILABLE', 'Choose an active service account with access to the project');
    return this.query.validate(actor.actor, tql || undefined);
  }

  async list(actor: Actor, projectId: WebhookScope, page: {limit: number; cursor?: string}) {
    await this.authorize(actor, projectId);
    const scope = projectId === null ? 'project_id IS NULL' : 'project_id=$1';
    return queryPage<WebhookSubscription>(this.db, {
      sql: `SELECT ${columns} FROM webhook_subscriptions WHERE ${visibleSubscription} AND ${scope}`,
      values: projectId === null ? [] : [projectId],
    }, page, byName);
  }

  async get(actor: Actor, projectId: WebhookScope, id: string) {
    await this.authorize(actor, projectId);
    return this.subscription(this.db.pool, projectId, id);
  }

  async subscription(client: Connection, projectId: WebhookScope, id: string, lock = false) {
    const {revision: _revision, ...item} = await record(client, projectId, id, lock);
    return item;
  }

  async create(actor: Actor, projectId: WebhookScope, input: WebhookCreate) {
    await this.authorize(actor, projectId, this.db.pool, true);
    const transport = input.transport ?? 'webhook';
    requireTransport(transport,projectId,input.events,input.tql);
    const actorId = input.actorId?.toLowerCase() ?? actor.id;
    await this.authorizeActorAssignment(actor, actorId);
    const url = await this.validateUrl(input.url,transport);
    const bindings = await this.validateActor(actor, projectId, actorId, input.tql);
    const secret = transport==='webhook' ? newSecret() : null;
    const id = randomUUID();
    const item = await this.db.transaction(async ({client}) => {
      await this.authorize(actor, projectId, client, true);
      await this.authorizeActorAssignment(actor, actorId, client);
      await lockStoredQueryFields(client,bindings);
      return this.insertSubscription(client,id,projectId,actor.id,actorId,{...input,url},secret);
    });
    return {item, secret};
  }

  // The caller owns authorization and the enclosing provisioning transaction.
  async insertSubscription(client: PoolClient, id: string, projectId: WebhookScope, ownerId: string,
    actorId: string, input: WebhookCreate, secret: string|null, pluginInstallationId?:string) {
      const transport = input.transport ?? 'webhook';
      requireTransport(transport,projectId,input.events,input.tql,pluginInstallationId);
      if (transport!=='webhook' && input.excludeBody)
        throw new ApiError(400,'INVALID_INPUT','Chat delivery requires a message body');
      await this.validateSystemEvents(client,projectId,input.events,actorId);
      const {rows:[item]} = await client.query<WebhookSubscription>(
        `INSERT INTO webhook_subscriptions(id,project_id,owner_id,actor_id,name,url,events,tql,state,plugin_installation_id,transport,exclude_body)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${columns}`,
        [id,projectId,ownerId,actorId,input.name,publicUrl(input.url,transport),input.events,input.tql,
          input.enabled?'active':'disabled',pluginInstallationId,transport,input.excludeBody ?? false],
      );
      if (secret) await this.secrets.put(client, webhookSecret(id), secret);
      if (transport!=='webhook') await this.secrets.put(client,webhookEndpoint(id),input.url);
      return item!;
  }

  async update(actor: Actor, projectId: WebhookScope, id: string, input: WebhookPatch) {
    await this.authorize(actor, projectId, this.db.pool, true);
    const previous = await record(this.db.pool, projectId, id, false);
    requireMutable(previous);
    const transport = previous.transport ?? 'webhook';
    if (transport!=='webhook' && input.excludeBody)
      throw new ApiError(400,'INVALID_INPUT','Chat delivery requires a message body');
    if (transport!=='webhook' && input.version===undefined)
      throw new ApiError(400,'INVALID_INPUT','Chat endpoint changes require a webhook version');
    if (input.version!==undefined && input.version!==previous.revision)
      throw new ApiError(409,'WEBHOOK_CHANGED','Webhook configuration has changed');
    requireTransport(transport,projectId,input.events ?? previous.events,input.tql ?? previous.tql);
    const deliveryChanged = input.url !== undefined || input.events !== undefined || input.tql !== undefined ||
      input.actorId !== undefined || input.enabled === true || (previous.excludeBody && input.excludeBody === false);
    const ownerId = deliveryChanged ? actor.id : previous.ownerId;
    const defaultActor = previous.actorId === previous.ownerId ? ownerId : previous.actorId;
    const actorId = input.actorId === null ? actor.id : input.actorId?.toLowerCase() ?? defaultActor;
    let bindings: Awaited<ReturnType<QueryService['validate']>> = [];
    if (deliveryChanged) {
      await this.authorizeActorAssignment(actor, actorId);
      bindings = await this.validateActor(actor, projectId, actorId, input.tql ?? previous.tql);
    }
    const url = input.url === undefined ? undefined : await this.validateUrl(input.url,transport);
    return this.db.transaction(async ({client}) => {
      await this.authorize(actor, projectId, client, true);
      const current = await record(client, projectId, id, true);
      requireMutable(current);
      if (current.revision !== previous.revision)
        throw new ApiError(409, 'WEBHOOK_CHANGED', 'Webhook configuration has changed');
      if (deliveryChanged) await this.authorizeActorAssignment(actor, actorId, client);
      if (deliveryChanged) await this.validateSystemEvents(client,projectId,input.events ?? current.events,actorId);
      await lockStoredQueryFields(client,bindings);
      const state = input.enabled === undefined ? current.state : input.enabled ? 'active' : 'disabled';
      const destinationChanged = url!==undefined && (transport!=='webhook' || url!==current.url);
      const invalidate = state !== 'active' || actorId !== current.actorId || destinationChanged;
      if (invalidate) await cancelPending(client, id);
      if (url!==undefined && transport!=='webhook') await this.secrets.put(client,webhookEndpoint(id),url);
      const {rows:[item]} = await client.query<WebhookSubscription>(
        `UPDATE webhook_subscriptions SET name=coalesce($2,name),url=coalesce($3,url),events=coalesce($4,events),
         tql=coalesce($5,tql),state=$6,pause_reason=CASE WHEN $10 THEN NULL ELSE pause_reason END,
         owner_id=$7,actor_id=$8,revision=revision+1,queue_generation=queue_generation+CASE WHEN $11 THEN 1 ELSE 0 END,
         updated_at=clock_timestamp(),exclude_body=coalesce($13,exclude_body),
         last_success_at=CASE WHEN $12 THEN NULL ELSE last_success_at END,
         last_failure_at=CASE WHEN $12 THEN NULL ELSE last_failure_at END,
         failure_since=CASE WHEN $9 THEN NULL ELSE failure_since END
         WHERE id=$1 RETURNING ${columns}`,
        [id,input.name,url===undefined?undefined:publicUrl(url,transport),input.events,input.tql,state,ownerId,actorId,
          input.enabled===true || destinationChanged,input.enabled!==undefined,invalidate,destinationChanged,input.excludeBody],
      );
      return item!;
    });
  }

  async remove(actor: Actor, projectId: WebhookScope, id: string) {
    return this.db.transaction(async ({client}) => {
      await this.authorize(actor, projectId, client, true);
      requireMutable(await record(client, projectId, id, true));
      await this.secrets.remove(client, webhookSecret(id));
      await this.secrets.remove(client, webhookSecret(id, true));
      await this.secrets.remove(client,webhookEndpoint(id));
      await cancelPending(client, id);
      await client.query(`UPDATE webhook_subscriptions SET state='disabled',deleted_at=clock_timestamp(),
        revision=revision+1,queue_generation=queue_generation+1 WHERE id=$1`, [id]);
    });
  }

  async rotate(actor: Actor, projectId: WebhookScope, id: string, overlapSeconds: number) {
    const secret = newSecret();
    const item = await this.db.transaction(async ({client}) => {
      await this.authorize(actor, projectId, client, true);
      const sub = await record(client, projectId, id, true);
      requireMutable(sub);
      if (sub.transport && sub.transport!=='webhook')
        throw new ApiError(409,'WEBHOOK_CHAT_NO_SIGNING','Chat endpoints use their private URL for authentication');
      if (sub.previousSecretUntil && new Date(sub.previousSecretUntil).getTime() > Date.now())
        throw new ApiError(409, 'WEBHOOK_ROTATION_ACTIVE', 'The previous signing secret is still in its overlap period');
      const current = await this.secrets.read(client, webhookSecret(id));
      if (!current) throw missingWebhook();
      await this.secrets.put(client, webhookSecret(id, true), current);
      await this.secrets.put(client, webhookSecret(id), secret);
      const {rows:[item]} = await client.query<WebhookSubscription>(
        `UPDATE webhook_subscriptions SET previous_secret_until=clock_timestamp()+$2*interval '1 second',
         revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING ${columns}`, [id, overlapSeconds],
      );
      return item!;
    });
    return {item, secret};
  }

  private async validateUrl(url: string,transport:WebhookTransport) {
    if (url.includes('#')) throw new ApiError(400, 'OUTBOUND_ADDRESS', 'Webhook URL cannot include a fragment');
    const checked = await siteOutbound(this.db.pool).check(url);
    const parsed = new URL(checked);
    if (transport!=='webhook' && parsed.protocol!=='https:' && !['127.0.0.1','[::1]'].includes(parsed.hostname))
      throw new ApiError(400,'OUTBOUND_ADDRESS','Chat endpoints require HTTPS');
    return checked;
  }
}

export async function cancelPending(client: Connection, id: string, reason = 'WEBHOOK_DISABLED') {
  await client.query(
    `UPDATE webhook_deliveries SET status='cancelled',finished_at=clock_timestamp(),error_code=$2
     WHERE subscription_id=$1 AND status IN ('pending','retry')`, [id, reason],
  );
}

registerStoredQueryDependencies('webhook-subscription', async ({client,access,actor,bind,read}) => {
  const projects = access.accessibleProjects(actor,'webhook.project.manage','read');
  const visibleProjects = bind(projects.sql,projects.values);
  const system = bind('$1',[await access.can(actor,'webhook.manage',{},client,'read')]);
  return read(`SELECT s.id,s.name,ARRAY[s.tql] AS queries,s.project_id AS "projectId",
    CASE WHEN s.project_id IS NULL THEN ${system}::boolean
      ELSE s.project_id IN (SELECT id FROM (${visibleProjects}) allowed) END AS readable
    FROM webhook_subscriptions s WHERE s.deleted_at IS NULL AND ${possibleStoredFieldReferences('s.tql')}`);
});
