import {projectGrants, projectReadActions, readActionsSql, requiresActiveProject, restoreAllowed, productAdminProjectActions, productAdministrator, type AccessIntent} from './access-project-grants';
import {activeIssuePrincipal, issueRows, issueVisibilityFilter, issueVisibilityScope, projectIssuesPublished, projectPermission} from './issue-visibility-sql';
import {selectablePerson} from './selectable-people';
import {
  Inject,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Request } from 'express';
import type { PoolClient, QueryResultRow } from 'pg';
import {
  actions, visitorActions,
  actionRules,
  tokenAllows, tokenScopeSchema,
  directoryGlobalGrantActionSchema,
  idSchema,
  type Action,
  type Actor,
  type Scope,
  type WorkflowPrincipal,
} from '@taskcup/shared';
import { Database, EventBus, type Transaction } from './database';
import { ApiError, notFound, resourceNotFound } from './errors';
import {assertProjectImportIdle, projectImportPendingSql} from './issue-configuration';
import {requirePluginModule} from './plugin-context';
import {readPluginGrant} from './plugin-grant';
import {apiResource,issuer} from './oauth-resources';
import { TokenAdmission } from './token-admission';
import {ApiAdmission, type ChargeReadQuota} from './api-admission';
import {jiraBasicCredentials} from './compatibility-auth';
import { compactIssueRows, constrainIssueReadScope, defaultIssueVisibility, visibility, visibleIssues } from './access-issue-visibility';
import {workflowLeadSql, workflowPermissionSql, workflowPrincipalToken} from './workflow-access';
import { advancePermissionEpoch } from './permission-snapshot';
import {trackPermissionPeople, trackUnscopedPermissions} from './permission-reads';
import { projectScopeResolver } from './routes';
import {projectPermissionTable} from './permission-rules';
import {demoMode, demoSettings} from './demo-mode';
import {demoCredential, DemoRequestAdmission} from './demo-request-admission';
export {
  candidateIssueProjects, compactIssueRows, customIssueVisibility, defaultIssueVisibility, intersectReadScopes, registerIssueVisibility,
  visibleDocumentIssueRows, visibleIssueSet, visibleIssues, visibleSearchIssues,
} from './access-issue-visibility';

export type ProjectListAction = 'project.view' | 'project.settings.view';
type IssueScope = Scope & {inactive?: true};
type IssueBatchScope = {projectId:string;issueIds:readonly string[]};
type BatchIssueAction = Extract<Action,'issue.assign'|'issue.comment'|'issue.edit'|'issue.transition'|'issue.view'>;
// Every token scope includes read, including when the two lists have different write/admin scopes.
const consentedScopes = `ARRAY(
  (SELECT unnest(t.scopes) INTERSECT SELECT jsonb_array_elements_text(p.manifest->'scopes'))
  UNION SELECT 'read' WHERE cardinality(t.scopes)>0 AND jsonb_array_length(p.manifest->'scopes')>0
)`;
const participantGrant = (principals: string) => `(${principals} && g.tokens OR
  ('author'=ANY(${principals}) AND i.author_id=i.user_id) OR
  ('assignee'=ANY(${principals}) AND i.assignee_id=i.user_id))`;
const participantCanReadIssue = `cardinality(g.tokens)>0 AND ${projectIssuesPublished('i.project_id')} AND
  (i.security_level_id IS NULL OR l.principals && g.tokens) AND ${participantGrant('g.principals')}`;
type IssueReaderScope = {issueId: string; projectId: string; userIds: readonly string[]; includeArchived: boolean};
const issueAccessRow = (id: string) => `SELECT id,project_id,author_id,assignee_id,status_id,security_level_id,deleted_at,archived_at
  FROM issues WHERE id=${id}`;

const groupConfiguredActions = new Set<Action>([
  ...directoryGlobalGrantActionSchema.options, 'permission-directory.groups.delegate',
]);
const productAdminGlobalActions = new Set<Action>([
  'project.create', 'project.settings.list', 'permissions.admin', 'issue-config.manage', 'issue-config.project.assign',
  'customfields.global', 'notification.admin',
]);
const standardDirectoryActions = new Set<Action>([
  'permission-directory.people.browse', 'permission-directory.shared.create',
  'permission-directory.bulk.change', 'permission-directory.subscriptions.manage',
]);
const directoryAdminGrants = [
  'permission-directory.users.admin', 'permission-directory.product.admin', 'permission-directory.groups.delegate',
] as const;
const directoryAdminGrantsSql = `ARRAY[${directoryAdminGrants.map(action => "'" + action + "'").join(',')}]`;
export const holdsDirectoryAdministration = (account: string) =>
  `(${account}.sysadmin OR directory_actions(${account}) && ${directoryAdminGrantsSql})`;
const isAdministrator = (actor: Actor) => !actor.guest &&
  (actor.sysadmin || directoryAdminGrants.some(action => actor.directoryActions?.includes(action)));
function adminAction(action: Action, readOnly: boolean) {
  const rule = actionRules[action];
  if (rule.scope === 'project') return !readOnly && productAdminProjectActions.has(action);
  return !!rule.sysadmin && !rule.authenticated &&
    !(rule.authenticatedWhen && process.env[rule.authenticatedWhen] === 'true') &&
    !standardDirectoryActions.has(action);
}
export const adminVerificationEndpoint = Symbol('admin verification endpoint');
export const AdminVerificationEndpoint = () => SetMetadata(adminVerificationEndpoint,true);

export const sessionCookie = 'taskcup_session';
export const tokenHash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
export interface ActorRequest extends Request {
  actor: Actor;
  scope?: IssueScope;
  chargeReadQuota?:ChargeReadQuota;
  releaseDemoRequest?: () => void;
}
@Injectable()
export class AccessService {
  private readonly requestCache = new WeakMap<
    Actor,
    Map<string, Promise<boolean>>
  >();
  private readonly issueActionCache = new WeakMap<Map<string, Promise<boolean>>, Map<string, Promise<Action[]>>>();
  readonly tokenAdmission: TokenAdmission;
  readonly apiAdmission: ApiAdmission;
  readonly demoRequests?: DemoRequestAdmission;
  constructor(@Inject(Database) private readonly db: Pick<Database,'pool'>, @Inject(EventBus) events?:EventBus) {
    this.tokenAdmission = new TokenAdmission(db);
    this.apiAdmission = new ApiAdmission(db,events);
    if (demoMode()) this.demoRequests = new DemoRequestAdmission(db.pool.options.max ?? 10,demoSettings().capacity+64);
  }
  async authenticate(cookie: string | undefined, activity = true): Promise<Actor | null> {
    const demo = demoMode();
    if (demo) {
      const key = demoCredential(cookie);
      return key ? this.demoRequests!.authenticate(key,() => this.lookupSession(key,activity,true)) : null;
    }
    const prefix = sessionCookie+'=';
    const token = cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(prefix))?.slice(prefix.length);
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
    return this.lookupSession(tokenHash(token),activity,false);
  }

  private async lookupSession(key: string, activity: boolean, demo: boolean): Promise<Actor | null> {
    const result = await this.db.pool.query<Actor>(
      `WITH live AS MATERIALIZED (
         SELECT u.id,u.sysadmin,localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language,s.id AS "sessionId",directory_actions(u) AS "directoryActions",
           EXISTS(SELECT FROM policy_guests g WHERE g.user_id=u.id) AS guest,
           ${demo ? 'false' : "$2::boolean AND (p.idle_minutes<>0 OR s.last_seen_at<statement_timestamp()-interval '1 minute')"} AS touch
           ${demo ? ',v.project_id AS "readProjectId"' : ''}
         FROM sessions s JOIN users u ON u.id=s.user_id CROSS JOIN account_security_policy p
         ${demo ? 'JOIN demo_visits v ON v.user_id=s.user_id AND v.idle_expires_at>statement_timestamp()' : ''}
         WHERE s.token_hash=$1 AND ${selectablePerson('u')} AND NOT u.service_account AND directory_product_allowed(u) AND account_session_live(s,p)
           AND session_identity_allowed(s,u)
       ), touched AS (
         UPDATE sessions s SET last_seen_at=greatest(s.last_seen_at,statement_timestamp()) FROM live
         WHERE s.id=live."sessionId" AND live.touch
       ) ${demo ? `, demo_activity AS (
         UPDATE demo_visits v SET last_active_at=statement_timestamp(),
           idle_expires_at=least(v.expires_at,statement_timestamp()+$3::int*interval '1 second')
         FROM live WHERE v.user_id=live.id AND $2 AND v.idle_expires_at>statement_timestamp()
           AND (v.last_active_at<statement_timestamp()-least(1.0,$3::int / 2.0)*interval '1 second'
             OR v.idle_expires_at < least(v.expires_at,statement_timestamp()+$3::int*interval '1 second')
                -least(1.0,$3::int / 2.0)*interval '1 second')
       )` : ''} SELECT id,sysadmin,language,guest,"sessionId","directoryActions"
       ${demo ? ',"readProjectId"' : ''} FROM live`,
      demo ? [key, activity, demoSettings().idleSeconds] : [key, activity],
    );
    const actor = result.rows[0];
    if (actor) this.requestCache.set(actor, new Map());
    return actor ?? null;
  }
  async authenticateVisitor(query: Pick<PoolClient,'query'> = this.db.pool): Promise<Actor | null> {
    if (demoMode()) return null;
    const {rows:[visitor]}=await query.query<Pick<Actor,'id'|'language'>>(`SELECT u.id,localization_site_language() AS language FROM users u
      WHERE u.anonymous_author AND (SELECT anonymous FROM policy_settings)`);
    return visitor ? {...visitor,sysadmin:false,anonymous:true,sessionId:''} : null;
  }
  async authenticateBearer(header: string, ip: string, expectedResource?:string, connection:Pick<PoolClient,'query'>=this.db.pool, jiraUsername?:string): Promise<Actor | null> {
    const delegated = /^Bearer +(toa_[A-Za-z0-9_-]{43})$/i.exec(header)?.[1];
    if (delegated) {
      const {rows:[actor]} = await connection.query<Actor>(`SELECT user_id AS id,sysadmin,guest,
        (SELECT localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) FROM users u WHERE u.id=user_id) AS language,
        (SELECT directory_actions(u) FROM users u WHERE u.id=user_id) AS "directoryActions",'' AS "sessionId",
        jsonb_strip_nulls(jsonb_build_object('id',id,'oauthClientId',client_id,'oauthGrantId',grant_id,'oauthScopes',scopes,
          'serviceAccount',service_account,'pluginProjectIds',oauth_visible_projects(client_id),
          'scopes',ARRAY(SELECT unnest(scopes) INTERSECT SELECT unnest($2::text[])))) AS token
        FROM oauth_access_audiences WHERE token_hash=$1 AND coalesce(resource,$3)=ANY($4::text[])`,
        [tokenHash(delegated),tokenScopeSchema.options,issuer(),expectedResource?[expectedResource]:[issuer(),apiResource()]]);
      if (actor) this.requestCache.set(actor,new Map());
      return actor ?? null;
    }
    const secret = /^Bearer +(trk_[A-Za-z0-9_-]{43})$/i.exec(header)?.[1];
    if (!secret) return null;
    // The indexed equality lookup compares SHA-256 digests of random tokens,
    // including monitoring credentials. PostgreSQL never compares raw secret prefixes.
    const {rows: [actor]} = await connection.query<Actor>(
      `WITH live AS MATERIALIZED (
         SELECT u.id,u.sysadmin,localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language,u.service_account,t.id AS token_id,t.last_used_at,directory_actions(u) AS "directoryActions",
           EXISTS(SELECT FROM policy_guests g WHERE g.user_id=u.id) AS guest,
           p.key AS plugin_key,p.id AS installation_id,policy_app_projects(p) AS project_ids,CASE WHEN p.id IS NULL THEN t.scopes ELSE
             ${consentedScopes} END AS scopes
         FROM api_tokens t JOIN users u ON u.id=t.owner_id
         LEFT JOIN plugin_installations p ON p.account_id=u.id
         WHERE t.token_hash=$1 AND t.revoked_at IS NULL AND t.expires_at>statement_timestamp() AND ${selectablePerson('u')}
           AND directory_product_allowed(u)
           AND ($3::text IS NULL OR u.email=lower($3) OR u.id::text=lower($3))
           AND (p.id IS NULL OR (p.enabled AND plugin_credential_matches(p,t.id)))
           AND (u.service_account OR sso_personal_tokens_allowed(u.id))
       ), touch AS (
         UPDATE api_tokens t SET last_used_at=statement_timestamp(),last_used_ip=$2
         FROM live WHERE t.id=live.token_id AND t.revoked_at IS NULL AND
           (t.last_used_at IS NULL OR t.last_used_at < statement_timestamp()-interval '1 minute')
       ) SELECT id,sysadmin,language,guest,"directoryActions",'' AS "sessionId",jsonb_strip_nulls(jsonb_build_object('id',token_id,'scopes',scopes,
         'serviceAccount',service_account,'pluginKey',plugin_key,'pluginInstallationId',installation_id,'pluginProjectIds',project_ids)) AS token FROM live`, [tokenHash(secret),ip,jiraUsername ?? null],
    );
    if (actor) this.requestCache.set(actor, new Map());
    return actor ?? null;
  }
  authenticateJiraBasic(credential:NonNullable<ReturnType<typeof jiraBasicCredentials>>,ip:string) {
    return this.authenticateBearer(credential.bearer,ip,undefined,this.db.pool,credential.username);
  }
  async authenticatePlugin(cookie: string | undefined, installation: string, grant?: string, activity = true): Promise<Actor | null> {
    if (!idSchema.safeParse(installation).success)
      throw new ApiError(400,'INVALID_INPUT','Invalid plugin installation');
    const user = await this.authenticate(cookie, activity);
    if (!user) return null;
    const {context,moduleKey,version}=await readPluginGrant(this.db,user,installation,grant);
    const {rows:[token]} = await this.db.pool.query<NonNullable<Actor['token']>>(
      `SELECT t.id, ${consentedScopes} AS scopes,
         false AS "serviceAccount",p.key AS "pluginKey",p.id AS "pluginInstallationId",policy_app_projects(p) AS "pluginProjectIds"
       FROM plugin_installations p JOIN users u ON u.id=p.account_id AND u.active
       JOIN api_tokens t ON t.id=p.token_id AND t.owner_id=u.id AND t.revoked_at IS NULL AND t.expires_at>now()
       WHERE p.id=$1 AND p.enabled AND p.manifest->>'version'=$2`, [installation,version],
    );
    if (!token) return null;
    await requirePluginModule(this.db,this,user,context,installation,moduleKey,version);
    this.requestCache.set(user,new Map());
    user.token = token;
    return user;
  }

  async pluginServiceActor(installationId:string, connection:Pick<PoolClient,'query'>=this.db.pool, lock=true) {
    const {rows:[actor]}=await connection.query<Actor>(`SELECT u.id,false AS sysadmin,'' AS "sessionId",
      jsonb_strip_nulls(jsonb_build_object('id',t.id,'scopes',${consentedScopes},'serviceAccount',true,
        'pluginKey',p.key,'pluginInstallationId',p.id,'pluginProjectIds',policy_app_projects(p))) AS token
      FROM plugin_installations p JOIN users u ON u.id=p.account_id
      JOIN api_tokens t ON t.id=p.token_id AND t.owner_id=u.id
      WHERE p.id=$1 AND p.enabled AND p.error_code IS NULL AND ${selectablePerson('u')} AND directory_product_allowed(u)
        AND t.revoked_at IS NULL AND t.expires_at>statement_timestamp() AND plugin_credential_matches(p,t.id)
      ${lock ? 'FOR SHARE OF p,u,t' : ''}`,[installationId]);
    return actor;
  }
  async requireAdminVerification(actor: Actor, {
    client = this.db.pool, always = false, activity = true,
  }: {client?: Pick<PoolClient,'query'>; always?: boolean; activity?: boolean} = {}) {
    const {rows:[decision]} = await client.query<{allowed:boolean}>(`
      WITH live AS MATERIALIZED (
        SELECT s.id FROM sessions s JOIN users u ON u.id=s.user_id CROSS JOIN account_security_policy p
        WHERE s.id=$1 AND u.id=$2 AND ${selectablePerson('u')} AND directory_product_allowed(u)
          AND NOT u.service_account AND ${holdsDirectoryAdministration('u')}
          AND s.admin_verified_until>clock_timestamp() AND account_session_live(s,p)
      ), refreshed AS (
        UPDATE sessions s SET admin_verified_until=clock_timestamp()+p.admin_reauth_minutes * interval '1 minute'
        FROM live,account_security_policy p WHERE $4 AND p.admin_reauth_minutes>0 AND s.id=live.id
          AND s.admin_verified_until>clock_timestamp() RETURNING 1
      ) SELECT CASE WHEN admin_reauth_minutes=0 AND NOT $3 THEN true
        WHEN $4 AND admin_reauth_minutes>0 THEN EXISTS (SELECT 1 FROM refreshed)
        ELSE EXISTS (SELECT 1 FROM live) END AS allowed
        FROM account_security_policy`,[actor.sessionId,actor.id,always,activity]);
    if (!decision?.allowed)
      throw new ApiError(403,'ADMIN_VERIFICATION_REQUIRED','Verify your password to access system administration');
  }

  async verifyAdminAction(actor: Actor, action: Action, options: {
    client?: Pick<PoolClient,'query'>; readOnly?: boolean; activity?: boolean;
  } = {}) {
    if (!actor.sessionId || !adminAction(action, options.readOnly ?? false)) return;
    const current = options.client ? await this.currentDirectoryActor(actor, options.client) : actor;
    if (current && isAdministrator(current)) await this.requireAdminVerification(current, options);
  }

  private globalActions(actor: Actor): Action[] {
    if (actor.anonymous) return visitorActions.filter(action=>actionRules[action].scope==='global');

    return actions
      .filter((action) => {
        const rule = actionRules[action];
        return (
          rule.scope === 'global' && tokenAllows(actor, action) &&
          !!(
            rule.authenticated ||
            (rule.authenticatedWhen &&
              process.env[rule.authenticatedWhen] === 'true') ||
            (rule.sysadmin && actor.sysadmin) ||
            actor.directoryActions?.includes(action) ||
            (action === 'mfa.admin.verify' && isAdministrator(actor)) ||
            (productAdministrator(actor) && productAdminGlobalActions.has(action))
          )
        );
      })
      .sort();
  }

  async availableGlobalActions(actor: Actor) {
    const current = actor.anonymous || this.requestCache.has(actor) ? actor : await this.currentDirectoryActor(actor, this.db.pool);
    if (!current) return [];
    const allowed = this.globalActions(current);
    for (const action of actions) {
      if (actionRules[action].projectFallback && !allowed.includes(action) && await this.can(current, action))
        allowed.push(action);
    }
    return allowed.sort();
  }

  // Resolve project-independent subjects and all project role assignments once.
  // Only the chosen page needs the full action set returned by accessibleProjects.
  projectListScope(actor: Actor, action: ProjectListAction | 'board.view') {
    if (!tokenAllows(actor, action)) return {sql: 'SELECT id,name FROM projects WHERE FALSE', values: []};
    const projects = actor.token?.pluginProjectIds ?? null;
    const restricted = actor.readProjectId ?? null;
    if (productAdministrator(actor) && productAdminProjectActions.has(action)) return {
      sql: 'SELECT id,name FROM projects WHERE ($1::uuid[] IS NULL OR id=ANY($1)) AND ($2::uuid IS NULL OR id=$2)',
      values: [projects, restricted],
    };
    return {
      sql: `WITH account AS MATERIALIZED (
        SELECT u.anonymous_author,u.service_account,g.project_id AS guest_project,
          permission_subjects($1,NULL,$2) AS subjects
        FROM users u LEFT JOIN policy_guests g ON g.user_id=u.id WHERE u.id=$1
      ), roles AS MATERIALIZED (
        SELECT project_id,array_agg('role:'||role_id) AS subjects FROM (
          SELECT project_id,role AS role_id FROM project_members WHERE user_id=$1
          UNION ALL SELECT project_id,role_id FROM permission_assignments WHERE user_id=$1
          UNION ALL SELECT a.project_id,a.role_id
            FROM permission_effective_groups($1) g JOIN permission_assignments a USING(group_id)
        ) r GROUP BY project_id
      )
      SELECT p.id,p.name FROM projects p
      JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id AND r.action=$3
      CROSS JOIN account a LEFT JOIN roles ON roles.project_id=p.id
      WHERE ($4::uuid[] IS NULL OR p.id=ANY($4)) AND ($5::uuid IS NULL OR p.id=$5)
        AND CASE WHEN a.guest_project<>p.id THEN false
          WHEN a.anonymous_author OR a.service_account OR a.guest_project IS NOT NULL
            THEN r.principals && permission_subjects($1,p.id,$2)
          ELSE cardinality(a.subjects)>0 AND r.principals && (a.subjects || roles.subjects)
        END`,
      values: [actor.id, actor.sysadmin, action, projects, restricted],
    };
  }

  // Subquery with the first three bind parameters reserved. Callers append
  // filters, ordering and LIMIT to the authorized rows, in the same snapshot.
  accessibleProjects(actor: Actor, action: Action = 'project.view', intent: 'action' | 'read' = 'action',
    catalogue: boolean | readonly Action[] = false, candidates?: string) {
    return projectGrants(actor, action, intent, catalogue === true, true,
      typeof catalogue === 'boolean' ? undefined : catalogue, candidates);
  }

  // A project reference needs only project.view. Contextual issue grants affect
  // the available actions in the catalogue, never the visibility of the reference.
  visibleProjectReferences(actor: Actor, catalogue = false) {
    return projectGrants(actor,'project.view','read',catalogue,false);
  }

  visibleIssues(actor: Actor, includeDeleted = false) {
    return visibleIssues(this, actor, includeDeleted);
  }

  // Apply the usual issue visibility to the caller's materialized key lookup.
  visibleIssueSelection(actor: Actor, includeDeleted = false, lookup = false) {
    if (visibility !== defaultIssueVisibility) {
      const visible = this.visibleIssues(actor, includeDeleted);
      return {...visible, sql: `SELECT v.* FROM (${visible.sql}) v WHERE v.id IN (SELECT id FROM selected_issues)`};
    }
    return constrainIssueReadScope(actor, {
      sql: `SELECT i.* FROM selected_issues i WHERE ${issueVisibilityFilter('$1', '$2', '$3', includeDeleted, undefined, false, lookup)}`,
      values: [actor.id, actor.sysadmin, 'issue.view'],
    });
  }

  // For ID lookups. A lateral caller can supply the ID expression to anchor
  // the primary-key lookup before evaluating the visibility predicates.
  // The anchored lookup returns only the columns needed by the access policy.
  visibleIssueReferences(actor: Actor, includeDeleted = false, id?: string) {
    if (visibility !== defaultIssueVisibility) {
      const visible = visibleIssues(this, actor, includeDeleted);
      return id ? {...visible,sql:`SELECT * FROM (${visible.sql}) i WHERE i.id=${id}`} : visible;
    }
    const source = id ? `(${issueAccessRow(id)} OFFSET 0)` : 'issues';
    return constrainIssueReadScope(actor, {
      sql: `SELECT i.* FROM ${source} i WHERE ${issueVisibilityFilter('$1', '$2', '$3', includeDeleted, undefined, false, !id)}`,
      values: [actor.id, actor.sysadmin, 'issue.view'],
    });
  }

  // Discover projects for per-project audiences when each issue reference
  // is checked separately. Contextual grants can match an issue without
  // scanning the project to prove that an example already exists.
  possibleIssueProjects(actor: Actor) {
    return projectGrants(actor,'issue.view','read',false,visibility !== defaultIssueVisibility);
  }

  defaultVisibleIssues(actor: Actor, includeDeleted = false, heap?: boolean, rowSource: 'issues' | 'query_document_issue_rows' = 'issues', populatedProjects = false) {
    return issueVisibilityScope(actor,includeDeleted,heap,rowSource,populatedProjects);
  }

  // Historical issue references carry their original project, author, assignee and
  // security level. Resolve those references against the current source grants.
  issueSnapshotVisibility(actor: Actor, bind: (value: unknown) => string) {
    if (!tokenAllows(actor, 'issue.view') || visibility !== defaultIssueVisibility) return 'FALSE';
    const restricted = actor.token?.pluginProjectIds;
    const projects = actor.readProjectId
      ? [actor.readProjectId].filter(id => !restricted || restricted.includes(id))
      : restricted;
    const scope = projects ? ` AND i.project_id=ANY(${bind(projects)}::uuid[])` : '';
    return issueVisibilityFilter(bind(actor.id), bind(actor.sysadmin), "'issue.view'", true) + scope;
  }

  // Aggregates grouped by security level and viewer relationship can apply the
  // default visibility policy without reopening the individual issue rows.
  issueVisibilityGroups(actor: Actor, project: string | readonly string[], levels: 'allowed' | 'denied' = 'allowed') {
    if (visibility !== defaultIssueVisibility) return;
    const projects = typeof project === 'string' ? [project] : project;
    const levelAllowed = 'l.principals && subjects.tokens';
    return {
      values: [actor.id, actor.sysadmin, projects, actor.token?.pluginProjectIds ?? null, actor.readProjectId ?? null],
      sql: `SELECT p.id,coalesce(r.principals && subjects.tokens,false) AS project_wide,
        coalesce('author'=ANY(r.principals),false) AND eligible.active AS author,
        coalesce('assignee'=ANY(r.principals),false) AND eligible.active AS assignee,
        ARRAY(SELECT l.id FROM permission_levels l
          WHERE l.project_id=p.id AND (${levelAllowed}) IS ${levels === 'denied' ? 'NOT ' : ''}TRUE) AS security_levels
        FROM projects p LEFT JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id AND r.action='issue.view'
        CROSS JOIN LATERAL (SELECT permission_subjects($1,p.id,$2) AS tokens OFFSET 0) subjects
        CROSS JOIN LATERAL (SELECT ${activeIssuePrincipal('$1')} AS active OFFSET 0) eligible
        WHERE p.id=ANY($3::uuid[]) AND ($4::uuid[] IS NULL OR p.id=ANY($4)) AND ($5::uuid IS NULL OR p.id=$5) AND ${projectIssuesPublished('p.id')}`,
    };
  }


  // Configuration maintenance needs a coverage decision independent of the
  // presence of issue records. A private value must not become discoverable
  // from whether maintenance allows the same operation on an empty field.
  completeIssueCoverage(actor: Actor, {includeStagedProjects = false} = {}) {
    if (visibility !== defaultIssueVisibility || actor.anonymous || actor.readProjectId ||
        actor.token?.pluginProjectIds || !tokenAllows(actor, 'issue.view')) {
      return {sql: 'SELECT id FROM projects WHERE FALSE', values: []};
    }
    return {
      sql: `SELECT p.id FROM projects p JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id AND r.action='issue.view'
        CROSS JOIN LATERAL (SELECT permission_subjects($1,p.id,$2) AS tokens OFFSET 0) subject
        WHERE ${includeStagedProjects ? '' : projectIssuesPublished('p.id') + ' AND '}r.principals && subject.tokens AND NOT EXISTS (
          SELECT FROM permission_levels level WHERE level.project_id=p.id
            AND (level.principals && subject.tokens) IS NOT TRUE)`,
      values: [actor.id, actor.sysadmin],
    };
  }

  // The caller supplies a set of FK-backed issue IDs selected from one project.
  // A project-wide grant leaves only deleted or protected issues to check
  // individually. Evaluate the grant and the exceptions in the same snapshot.
  visibleIssueLinks(actor: Actor, projectId: string) {
    const visible = this.visibleIssues(actor);
    const fallback = (issueId: string, candidates: string) => `(${issueId} IN (
      SELECT id FROM (${visible.sql}) allowed WHERE id=ANY(ARRAY(${candidates}))
    )) IS TRUE`;
    if (visibility !== defaultIssueVisibility || actor.readProjectId || actor.token?.pluginProjectIds && !actor.token.pluginProjectIds.includes(projectId))
      return {values: visible.values, predicate: fallback};
    const project = '$' + (visible.values.length + 1);
    const grant = `EXISTS (SELECT 1 FROM projects p JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id
      WHERE p.id=${project} AND r.action=$3 AND ${projectPermission('$1', '$2')}
        AND ${projectIssuesPublished('p.id')})`;
    return {
      values: [...visible.values, projectId],
      predicate: (issueId: string, candidates: string) => `CASE WHEN ${grant} THEN ${issueId} NOT IN (
        SELECT i.id FROM issues i
        WHERE i.project_id=${project} AND (i.deleted_at IS NOT NULL OR i.security_level_id IS NOT NULL)
          AND (${issueVisibilityFilter('$1', '$2', '$3')}) IS NOT TRUE
          AND EXISTS (SELECT 1 FROM (${candidates}) candidate WHERE candidate.issue_id=i.id OFFSET 0)
      ) ELSE ${fallback(issueId, candidates)} END`,
    };
  }

  // Both endpoints of a stored link are FK-backed. For the default policy
  // it is cheaper to enumerate exceptions than every readable issue.
  unreadableLinkedIssues(actor: Actor) {
    if (visibility !== defaultIssueVisibility || actor.anonymous || actor.readProjectId) return undefined;
    const pluginProjects = actor.token?.pluginProjectIds;
    const pluginScope = pluginProjects ? ' AND i.project_id=ANY($4::uuid[])' : '';
    const grantScope = pluginProjects ? ' AND p.id=ANY($4::uuid[])' : '';
    const readable = '(' + issueVisibilityFilter('$1', '$2', '$3') + pluginScope + ') IS NOT TRUE';
    return {
      sql: `WITH denied_projects AS MATERIALIZED (
        SELECT p.id FROM projects p WHERE p.id IN (SELECT project_id FROM site_export_project_import_workspace) OR NOT EXISTS (
          SELECT FROM permission_rules r WHERE r.scheme_id=p.permission_scheme_id
            AND r.action=$3 AND ${projectPermission('$1', '$2')}${grantScope}
        )
      ), denied_levels AS MATERIALIZED (
        SELECT l.project_id,l.id FROM permission_levels l
        WHERE NOT EXISTS (SELECT FROM denied_projects p WHERE p.id=l.project_id)
          AND (l.principals && permission_subjects($1,l.project_id,$2)) IS NOT TRUE
      )
      SELECT i.id FROM issues i WHERE i.deleted_at IS NOT NULL
        -- Bound the partial UUID index even before ANALYZE.
        AND i.id BETWEEN '00000000-0000-0000-0000-000000000000' AND 'ffffffff-ffff-ffff-ffff-ffffffffffff'
      UNION ALL
      SELECT restricted.id FROM denied_levels l JOIN LATERAL (
        SELECT i.id FROM issues i WHERE i.project_id=l.project_id
          AND i.security_level_id=l.id AND i.deleted_at IS NULL OFFSET 0
      ) restricted ON true
      UNION ALL
      SELECT restricted.id FROM denied_projects p JOIN LATERAL (
        SELECT i.id FROM issues i WHERE i.project_id=p.id AND i.deleted_at IS NULL
          AND ${readable} OFFSET 0
      ) restricted ON true`,
      values: [actor.id, actor.sysadmin, 'issue.view', ...(pluginProjects ? [pluginProjects] : [])],
    };
  }

  // Decide from grants alone so project-wide operations cannot reveal restricted issue rows.
  async canViewAllProjectIssues(actor: Actor, projectId: string | null, query: Pick<PoolClient, 'query'>) {
    if (!tokenAllows(actor, 'issue.view') || visibility !== defaultIssueVisibility || actor.anonymous) return false;
    if (actor.readProjectId && projectId?.toLowerCase() !== actor.readProjectId.toLowerCase()) return false;
    const scoped = actor.token?.pluginProjectIds;
    if (scoped && (!projectId || !scoped.includes(projectId.toLowerCase()))) return false;
    // Shared security schemes materialize the current principals on each
    // project's active levels. Retired rows can remain as history references.
    const {rows: [result]} = await query.query<{allowed: boolean}>(
      `SELECT coalesce(bool_and((
         p.id NOT IN (SELECT project_id FROM site_export_project_import_workspace)
         AND EXISTS (SELECT FROM permission_rules r WHERE r.scheme_id=p.permission_scheme_id
           AND r.action='issue.view' AND r.principals && subject.tokens)
         AND NOT EXISTS (SELECT FROM permission_levels l WHERE l.project_id=p.id AND NOT l.retiring
           AND NOT (l.principals && subject.tokens))
       )), $3::uuid IS NULL) AS allowed
       FROM projects p CROSS JOIN LATERAL (SELECT permission_subjects($1,p.id,$2) AS tokens OFFSET 0) subject
       WHERE $3::uuid IS NULL OR p.id=$3`,
      [actor.id, actor.sysadmin, projectId],
    );
    return result?.allowed ?? false;
  }

  async issuePeople(
    scope: Required<Pick<Scope,'projectId'|'issueId'>> & Pick<IssueScope,'inactive'>,
    query: Pick<PoolClient, 'query'> = this.db.pool,
    userIds?: readonly string[],
    includeArchived = false,
  ) {
    if (visibility === defaultIssueVisibility) {
      const state = scope.inactive ? '(deleted_at IS NOT NULL OR archived_at IS NOT NULL)'
        : includeArchived ? 'deleted_at IS NULL' : 'deleted_at IS NULL AND archived_at IS NULL';
      return {
        sql: `WITH item AS MATERIALIZED (
          SELECT project_id,security_level_id,author_id,assignee_id
          FROM (${issueAccessRow('$1')} LIMIT 1) issue
          WHERE project_id=$2 AND ${projectIssuesPublished('$2::uuid')} AND ${state}
        ), readers AS MATERIALIZED (
          SELECT u.id,u.name,u.sysadmin,i.*,r.principals,
            permission_subjects(u.id,i.project_id,u.sysadmin) AS subjects
          FROM item i JOIN projects p ON p.id=$2 AND p.trashed_at IS NULL
          JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id AND r.action='issue.view'
          CROSS JOIN users u WHERE ${selectablePerson('u')} ${userIds ? 'AND u.id=ANY($3::uuid[])' : ''}
        )
        SELECT r.id,r.name FROM readers r LEFT JOIN permission_levels l ON l.id=r.security_level_id
        WHERE (r.security_level_id IS NULL OR l.principals && CASE WHEN l.project_id=r.project_id THEN r.subjects
          ELSE permission_subjects(r.id,l.project_id,r.sysadmin) END)
          AND (r.principals && r.subjects OR (
            (('author'=ANY(r.principals) AND r.author_id=r.id) OR ('assignee'=ANY(r.principals) AND r.assignee_id=r.id))
            AND ${activeIssuePrincipal('r.id','r.project_id','true')}
          ))`,
        values: userIds ? [scope.issueId, scope.projectId, userIds] : [scope.issueId, scope.projectId],
      };
    }
    const {rows} = await query.query<{id: string; sysadmin: boolean}>(
      `SELECT id,sysadmin FROM users WHERE ${selectablePerson('users')} ${userIds ? 'AND id=ANY($1::uuid[])' : ''}`,
      userIds ? [userIds] : [],
    );
    const allowed: string[] = [];
    for (const user of rows)
      if (await this.can({...user, sessionId: ''}, 'issue.view', scope, query, includeArchived || scope.inactive ? 'read' : 'action')) allowed.push(user.id);
    return {sql: `SELECT id,name FROM users WHERE ${selectablePerson('users')} AND id=ANY($1::uuid[])`, values: [allowed]};
  }

  async readersOfIssue(
    scope: Required<Pick<Scope,'projectId'|'issueId'>> & Pick<IssueScope,'inactive'>,
    userIds: readonly string[],
    query: Pick<PoolClient, 'query'> = this.db.pool,
    includeArchived = false,
  ) {
    if (!userIds.length) return [];
    trackPermissionPeople(query, scope, userIds);
    if (visibility !== defaultIssueVisibility) trackUnscopedPermissions(query);
    const people = await this.issuePeople(scope, query, userIds, includeArchived);
    const {rows} = await query.query<{id: string}>(`SELECT id FROM (${people.sql}) people`, people.values);
    return rows.map(({id}) => id);
  }

  async readersOfIssues(scopes: readonly IssueReaderScope[], query: Pick<PoolClient, 'query'>, action?: Action) {
    const readers = new Map<string, Set<string>>();
    if (!scopes.length) return readers;
    for (const scope of scopes) trackPermissionPeople(query, scope, scope.userIds);
    if (visibility !== defaultIssueVisibility) {
      trackUnscopedPermissions(query);
      const {rows: actors} = action ? await query.query<{id:string;sysadmin:boolean}>(
        'SELECT id,sysadmin FROM users WHERE id=ANY($1::uuid[])',
        [[...new Set(scopes.flatMap(scope => scope.userIds))]],
      ) : {rows: []};
      const byId = new Map(actors.map(actor => [actor.id,actor]));
      for (const scope of scopes) {
        const ids = await this.readersOfIssue(scope, scope.userIds, query, scope.includeArchived);
        const allowed = new Set<string>();
        for (const id of ids) {
          const actor = byId.get(id);
          if (!action || actor && await this.can({...actor,sessionId:''},action,scope,query,'write')) allowed.add(id);
        }
        readers.set(scope.issueId, allowed);
      }
      return readers;
    }
    // Set-based equivalent of permission_subjects for regular accounts. Keep
    // project-specific guest and service-account admission on the canonical path.
    const {rows} = await query.query<{issueId: string; userId: string}>(`
      WITH candidates AS MATERIALIZED (
        SELECT i.id AS issue_id,i.project_id,i.author_id,i.assignee_id,i.security_level_id,u.user_id
        FROM jsonb_to_recordset($1::jsonb) scope("issueId" uuid,"projectId" uuid,"userIds" uuid[],"includeArchived" boolean)
        CROSS JOIN LATERAL (
          SELECT id,project_id,author_id,assignee_id,security_level_id,deleted_at,archived_at
          FROM issues WHERE id=scope."issueId" LIMIT 1
        ) i
        CROSS JOIN unnest(scope."userIds") u(user_id)
        WHERE i.project_id=scope."projectId" AND i.deleted_at IS NULL AND (scope."includeArchived" OR i.archived_at IS NULL)
      ), reader_accounts AS MATERIALIZED (
        SELECT pair.user_id,pair.project_id,u.sysadmin,
          (NOT u.service_account AND g.user_id IS NULL) AS regular
        FROM (SELECT DISTINCT user_id,project_id FROM candidates) pair
        JOIN users u ON u.id=pair.user_id AND ${selectablePerson('u')}
        LEFT JOIN policy_guests g ON g.user_id=u.id
      ), reader_groups AS MATERIALIZED (
        SELECT a.user_id,m.group_id FROM (SELECT DISTINCT user_id FROM reader_accounts WHERE regular) a
        CROSS JOIN LATERAL (SELECT group_id FROM permission_effective_groups(a.user_id) OFFSET 0) m
      ), product_groups AS MATERIALIZED (
        SELECT g.group_id,
          coalesce((SELECT directory_product_access FROM permission_groups WHERE id=g.group_id),false)
          OR EXISTS (SELECT FROM directory_global_grant_groups
            WHERE action='permission-directory.product.admin' AND group_id=g.group_id) AS admitted
        FROM (SELECT DISTINCT group_id FROM reader_groups) g
      ), reader_roles AS (
        SELECT a.user_id,a.project_id,m.role FROM reader_accounts a
        JOIN project_members m ON m.project_id=a.project_id AND m.user_id=a.user_id WHERE a.regular
        UNION ALL
        SELECT a.user_id,a.project_id,m.role_id FROM reader_accounts a
        JOIN permission_assignments m ON m.project_id=a.project_id AND m.user_id=a.user_id WHERE a.regular
        UNION ALL
        SELECT a.user_id,a.project_id,m.role_id FROM reader_accounts a
        JOIN reader_groups g ON g.user_id=a.user_id
        JOIN permission_assignments m ON m.project_id=a.project_id AND m.group_id=g.group_id WHERE a.regular
      ), role_tokens AS (
        SELECT user_id,project_id,array_agg(DISTINCT 'role:' || role) AS tokens FROM reader_roles GROUP BY 1,2
      ), group_tokens AS (
        SELECT g.user_id,array_agg('group:' || g.group_id) AS tokens,bool_or(p.admitted) AS admitted
        FROM reader_groups g JOIN product_groups p USING(group_id) GROUP BY 1
      ), reader_grants AS MATERIALIZED (
        SELECT a.user_id,a.project_id,r.principals,p.archived,needed.principals AS required,CASE WHEN NOT a.regular
          THEN permission_subjects(a.user_id,a.project_id,a.sysadmin)
          WHEN NOT (a.sysadmin OR (SELECT product_access_required FROM directory_policy) IS FALSE OR coalesce(groups.admitted,false))
          THEN '{}'::text[]
          ELSE project_management_subjects(ARRAY['anyone','authenticated','user:' || a.user_id] ||
            CASE WHEN a.sysadmin THEN ARRAY['sysadmin'] ELSE '{}'::text[] END ||
            coalesce(roles.tokens,'{}') || coalesce(groups.tokens,'{}'),p.management,p.access_mode,true)
          END AS tokens
        FROM reader_accounts a
        JOIN projects p ON p.id=a.project_id AND p.trashed_at IS NULL
        JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id AND r.action='issue.view'
        LEFT JOIN project_permission_rules needed ON needed.scheme_id=p.permission_scheme_id AND needed.action=$2
        LEFT JOIN role_tokens roles USING(user_id,project_id)
        LEFT JOIN group_tokens groups USING(user_id)
      )
      SELECT i.issue_id AS "issueId",i.user_id AS "userId"
      FROM candidates i JOIN reader_grants g USING(user_id,project_id)
      LEFT JOIN permission_levels l ON l.id=i.security_level_id
      WHERE ${participantCanReadIssue}
        AND ($2::text IS NULL OR (NOT g.archived AND ${participantGrant('g.required')}))`, [JSON.stringify(scopes),action ?? null]);
    for (const {issueId, userId} of rows) {
      const ids = readers.get(issueId) ?? new Set<string>();
      ids.add(userId);
      readers.set(issueId, ids);
    }
    return readers;
  }

  // Migration already requires the default visibility policy. Resolve the
  // assignee and watcher audiences once per person in the destination project.
  projectMoveParticipants(projectId: string, ids: readonly string[], query: Pick<PoolClient,'query'>) {
    return query.query<{issueId:string;userId:string;assignee:boolean;watcher:boolean;readable:boolean}>(
      `WITH moved AS MATERIALIZED (
        SELECT id,author_id,assignee_id,security_level_id FROM issues WHERE project_id=$1 AND id=ANY($2::uuid[])
      ), participants AS MATERIALIZED (
        SELECT i.id AS issue_id,i.assignee_id AS user_id,false AS watcher FROM moved i WHERE i.assignee_id IS NOT NULL
        UNION ALL
        SELECT i.id,w.user_id,true FROM moved i JOIN issue_watchers w ON w.issue_id=i.id
      ), audiences AS MATERIALIZED (
        SELECT u.id,${activeIssuePrincipal('u.id')} AS admitted,
          permission_subjects(u.id,p.id,u.sysadmin) AS tokens,r.principals
        FROM (SELECT DISTINCT user_id FROM participants) people
        JOIN users u ON u.id=people.user_id AND ${selectablePerson('u')}
        JOIN projects p ON p.id=$1
        JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id AND r.action='issue.view'
      )
      SELECT i.id AS "issueId",m.user_id AS "userId",NOT m.watcher AS assignee,m.watcher,
        coalesce((i.security_level_id IS NULL OR l.principals && a.tokens) AND
          (a.principals && a.tokens OR (a.admitted AND
            (i.author_id=m.user_id AND 'author'=ANY(a.principals) OR
             i.assignee_id=m.user_id AND 'assignee'=ANY(a.principals)))),false) AS readable
      FROM participants m JOIN moved i ON i.id=m.issue_id
      LEFT JOIN audiences a ON a.id=m.user_id
      LEFT JOIN permission_levels l ON l.id=i.security_level_id`, [projectId,ids],
    );
  }

  async projectWideIssueParticipants(projectId: string, userIds: readonly string[], action: Action,
    query: Pick<PoolClient, 'query'>) {
    const {rows} = await query.query<{id: string}>(`
      SELECT u.id FROM projects p
      JOIN project_permission_rules v ON v.scheme_id=p.permission_scheme_id AND v.action='issue.view'
      JOIN project_permission_rules a ON a.scheme_id=p.permission_scheme_id AND a.action=$3
      JOIN users u ON u.id=ANY($2::uuid[]) AND ${selectablePerson('u')} AND NOT u.service_account
      CROSS JOIN LATERAL (SELECT permission_subjects(u.id,p.id,u.sysadmin) AS tokens OFFSET 0) subject
      WHERE p.id=$1 AND p.trashed_at IS NULL AND NOT p.archived AND v.principals && subject.tokens AND a.principals && subject.tokens`,
    [projectId,userIds,action]);
    return rows.map(({id}) => id);
  }

  draftIssuePeople(scope: {
    projectId: string; authorId: string; assigneeId?: string; parentId?: string; securityLevelId?: string | null;
  }) {
    const parent = '(SELECT security_level_id FROM issues WHERE id=$4 AND project_id=$1 AND deleted_at IS NULL)';
    const level = scope.securityLevelId === undefined ? parent : '$4::uuid';
    const draft = `(SELECT $1::uuid AS project_id,$2::uuid AS author_id,$3::uuid AS assignee_id,${level} AS security_level_id)`;
    const readable = issueRows('u.id', 'u.sysadmin', "'issue.view'", true, draft, undefined, false, {project:'$1::uuid'});
    return {
      sql: `SELECT u.id,u.name FROM users u WHERE ${selectablePerson('u')} AND EXISTS (${readable})`,
      values: [scope.projectId, scope.authorId, scope.assigneeId ?? null,
        scope.securityLevelId === undefined ? scope.parentId ?? null : scope.securityLevelId],
    };
  }

  private issueRelationshipTokens(user: string, issue: string) {
    return `|| CASE WHEN ${issue}.author_id=${user} THEN ARRAY['author'] ELSE '{}'::text[] END
      || CASE WHEN ${issue}.assignee_id=${user} THEN ARRAY['assignee'] ELSE '{}'::text[] END`;
  }

  async readableDraftAssignees(projectId:string,authorId:string,ids:readonly string[],query:Pick<PoolClient,'query'>) {
    if (visibility !== defaultIssueVisibility) return undefined;
    if (!ids.length) return new Set<string>();
    const draft = 'LATERAL (SELECT $1::uuid AS project_id,$2::uuid AS author_id,u.id AS assignee_id,NULL::uuid AS security_level_id)';
    const readable = issueRows('u.id','u.sysadmin',"'issue.view'",true,draft,undefined,false,{project:'$1::uuid'});
    const {rows} = await query.query<{id:string}>(
      `SELECT u.id FROM users u WHERE u.id=ANY($3::uuid[]) AND ${selectablePerson('u')} AND EXISTS (${readable})`,
      [projectId,authorId,ids],
    );
    return new Set(rows.map(row => row.id));
  }

  private issueSubjects(user: string, admin: string, project: string, issue: string) {
    return `(permission_subjects(${user},${project}.id,${admin}) ${this.issueRelationshipTokens(user,issue)})`;
  }

  async workflowPrincipalMatches(
    actor: Actor, scope: {projectId: string; issueId: string; authorId?: string; assigneeId?: string | null},
    principals: readonly WorkflowPrincipal[],
    query: Pick<PoolClient,'query'> = this.db.pool,
  ) {
    if (!principals.length || actor.anonymous) return false;
    const values: unknown[] = [actor.id, actor.sysadmin, scope.projectId, scope.issueId, principals.map(workflowPrincipalToken)];
    // Conditions are evaluated against the pre-transition author/assignee, even
    // when the current transaction has already written the transition screen.
    const author = scope.authorId === undefined ? 'i.author_id' : '$' + values.push(scope.authorId) + '::uuid';
    const assignee = scope.assigneeId === undefined ? 'i.assignee_id' : '$' + values.push(scope.assigneeId) + '::uuid';
    const {rows: [result]} = await query.query<{matched: boolean}>(
      `SELECT $5::text[] && (permission_subjects($1,p.id,$2)
        || CASE WHEN ${author}=$1 THEN ARRAY['author'] ELSE '{}'::text[] END
        || CASE WHEN ${assignee}=$1 THEN ARRAY['assignee'] ELSE '{}'::text[] END
        || ${workflowLeadSql('$1','p.lead_id')}) AS matched
       FROM issues i JOIN projects p ON p.id=i.project_id WHERE i.project_id=$3 AND i.id=$4`,
      values,
    );
    return result?.matched ?? false;
  }

  async workflowIssueAllows(
    actor: Actor, action: Action, scope: {projectId: string; issueId: string},
    query: Pick<PoolClient,'query'> = this.db.pool,
    options?: {transitionScreen: boolean},
  ) {
    return (await this.workflowAllowedIssues(actor, action, scope.projectId, [scope.issueId], query, options)).has(scope.issueId);
  }

  async workflowAllowedIssues(
    actor: Actor, action: Action, projectId: string, issueIds: readonly string[],
    query: Pick<PoolClient,'query'> = this.db.pool,
    {transitionScreen}: {transitionScreen?: boolean} = {},
  ) {
    if (!issueIds.length) return new Set<string>();
    const projects = actor.token?.pluginProjectIds;
    if ((actor.readProjectId && actor.readProjectId !== projectId.toLowerCase()) ||
        (projects && !projects.includes(projectId.toLowerCase())))
      return new Set<string>();
    const permission = workflowPermissionSql(
      'p.status_properties->i.status_id::text', '$4',
      actor.anonymous ? 'p.tokens' : `(p.tokens ${this.issueRelationshipTokens('$1','i')} || ${workflowLeadSql('$1','p.lead_id')})`,
      transitionScreen,
    );
    const {rows} = await query.query<{id: string}>(
      `WITH project AS MATERIALIZED (
        SELECT p.id,p.lead_id,w.status_properties,
          CASE WHEN w.status_properties<>'{}'::jsonb THEN permission_subjects($1,p.id,$2) END AS tokens
        FROM projects p LEFT JOIN workflow_schemes w ON w.project_id=p.id WHERE p.id=$3
       )
       SELECT i.id FROM issues i JOIN project p ON p.id=i.project_id
       WHERE i.id=ANY($5::uuid[]) AND ${permission}`,
      [actor.id, actor.sysadmin, projectId, action, issueIds],
    );
    return new Set(rows.map(({id}) => id));
  }

  // Bulk issue writes can join the few configured statuses instead of
  // evaluating the same project's subject memberships for each issue.
  issueWorkflowGrantScope(actor: Actor, action: Action) {
    const tokens = actor.anonymous ? 'p.tokens' : `(p.tokens || ${workflowLeadSql('$1','p.lead_id')})`;
    const allowed = (subjects: string) => workflowPermissionSql('s.value', '$3', subjects);
    return {
      sql: `WITH projects_with_properties AS MATERIALIZED (
        SELECT w.project_id,w.status_properties,p.lead_id,permission_subjects($1,p.id,$2) AS tokens
        FROM workflow_schemes w JOIN projects p ON p.id=w.project_id WHERE w.status_properties<>'{}'::jsonb
      )
      SELECT p.project_id,s.key::uuid AS status_id,${allowed(tokens)} AS general,
        ${actor.anonymous ? 'false AS author,false AS assignee' :
          `${allowed(tokens + " || ARRAY['author']")} AS author,${allowed(tokens + " || ARRAY['assignee']")} AS assignee`}
      FROM projects_with_properties p CROSS JOIN LATERAL jsonb_each(p.status_properties) s`,
      values: [actor.id, actor.sysadmin, action],
    };
  }

  // Issue visibility is already applied by the caller. Split the additional
  // read grant into project-wide, reporter and assignee permissions.
  issueReadGrantScope(actor: Actor, action: Action, projects?: readonly string[]) {
    const allowed = tokenAllows(actor, action);
    return {
      sql: allowed
        ? `SELECT p.id,r.principals && permission_subjects($1,p.id,$2) AS general,
             ${actor.anonymous ? 'false AS author,false AS assignee' : "'author'=ANY(r.principals) AS author,'assignee'=ANY(r.principals) AS assignee"}
           FROM projects p JOIN ${projectPermissionTable(action)} r ON r.scheme_id=p.permission_scheme_id
           WHERE r.action=$3${projects ? ' AND p.id=ANY($4::uuid[])' : ''}`
        : 'SELECT NULL::uuid AS id,false AS general,false AS author,false AS assignee WHERE FALSE',
      values: allowed ? [actor.id, actor.sysadmin, action, ...(projects ? [projects] : [])] : [],
    };
  }

  private participantGrants(pairs: string) {
    return `SELECT pairs.user_id,pairs.project_id,r.principals,
      permission_subjects(u.id,p.id,u.sysadmin) AS tokens
      FROM (${pairs}) pairs JOIN users u ON u.id=pairs.user_id AND u.active
      JOIN projects p ON p.id=pairs.project_id
      JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id AND r.action='issue.view'`;
  }

  private readableIssueParticipantRows(memberships: string, projectId?: string, withUsers = false) {
    // Resolve each participant's grants once and evaluate them against the
    // same compact visibility columns used by document search.
    return `WITH participating AS MATERIALIZED (
        SELECT m.user_id,i.id AS issue_id,i.project_id,i.security_level_id,i.author_id,i.assignee_id
        FROM (${memberships}) m JOIN ${compactIssueRows()} i ON i.id=m.issue_id AND i.deleted_at IS NULL
        ${projectId ? 'WHERE i.project_id='+projectId : ''}
      ), reader_grants AS MATERIALIZED (
        ${this.participantGrants('SELECT DISTINCT user_id,project_id FROM participating')}
      ), participant_levels AS MATERIALIZED (
        SELECT l.id,l.principals FROM permission_levels l
        WHERE l.id IN (SELECT DISTINCT security_level_id FROM participating WHERE security_level_id IS NOT NULL)
      )
      SELECT i.issue_id${withUsers ? ',i.user_id' : ''} FROM participating i JOIN reader_grants g USING(user_id,project_id)
      LEFT JOIN participant_levels l ON l.id=i.security_level_id
      WHERE ${participantCanReadIssue}`;
  }

  readableIssueParticipants(memberships: string) {
    return this.readableIssueParticipantRows(memberships, undefined, true);
  }

  issueParticipantMatch(memberships: string, scope?: {projectId: string; name: string}) {
    const sql = this.readableIssueParticipantRows(memberships, scope?.projectId);
    const ids = scope ? 'SELECT issue_id FROM ' + scope.name : sql;
    return {...(scope && {sql}), match: `((i.id IN (${ids})) IS TRUE)`};
  }

  // One request asks for several actions on the same issue (route guard, transitions, card actions):
  // outside a transaction they share a single read of the actions the issue grants. A read route that
  // also checks an action (the transitions of a viewed issue) gets both intents from that one read.
  async issueActions(
    actor: Actor,
    scope: Required<Pick<Scope,'projectId'|'issueId'>> & Pick<IssueScope,'inactive'>,
    query: Pick<PoolClient, 'query'> = this.db.pool,
    intent: 'action' | 'read' = 'action',
  ) {
    const request = query === this.db.pool ? this.requestCache.get(actor) : undefined;
    if (!request) return this.readIssueActions(actor, scope, query, intent);
    let cached = this.issueActionCache.get(request);
    if (!cached) this.issueActionCache.set(request, cached = new Map());
    const key = (state: 'action' | 'read') => [scope.projectId, scope.issueId, scope.inactive, state].join('/');
    const previous = cached.get(key(intent));
    if (previous) return previous;
    const entries: [string, Promise<Action[]>][] = [];
    if (scope.inactive || visibility !== defaultIssueVisibility) {
      entries.push([key(intent), this.readIssueActions(actor, scope, query, intent)]);
    } else {
      const states = this.readIssueActionStates(actor, scope, query);
      entries.push([key('read'), states.then(({read}) => read)], [key('action'), states.then(({action}) => action)]);
    }
    for (const [name, actions] of entries) {
      cached.set(name, actions);
      actions.catch(() => cached.delete(name));
    }
    return cached.get(key(intent))!;
  }

  async issueActionMatrix(
    actor: Actor,
    issueIds: readonly string[],
    query: Pick<PoolClient, 'query'> = this.db.pool,
    intent: 'action' | 'read' = 'action',
    scope?: {projectId: string; inactive?: true},
  ) {
    if (issueIds.length === 0) return new Map<string, Action[]>();
    const includeInactive = intent === 'read' || scope?.inactive;
    const visible = this.visibleIssueSelection(actor, includeInactive, issueIds.length === 1);
    const readState = scope?.inactive ? 'AND (i.deleted_at IS NOT NULL OR i.archived_at IS NOT NULL)'
      : intent === 'read' ? "AND i.deleted_at IS NULL AND (i.archived_at IS NULL OR r.action='issue.view')" : '';
    const values = [...visible.values];
    const user = '$' + values.push(actor.id);
    const admin = '$' + values.push(actor.sysadmin);
    const ids = '$' + values.push([...issueIds]);
    const projectFilter = scope ? 'WHERE i.project_id=$' + values.push(scope.projectId) : '';
    const workflowTokens = actor.anonymous ? 'i.tokens' : `(i.tokens || ${workflowLeadSql(user,'i.lead_id')})`;
    const result = await query.query<{id:string; actions:Action[]}>(
      `WITH selected_issues AS MATERIALIZED (
        SELECT i.* FROM (SELECT DISTINCT unnest(${ids}::uuid[]) AS id) requested
        JOIN LATERAL (${issueAccessRow('requested.id')} LIMIT 1) i ON true
       ), target AS MATERIALIZED (
        SELECT i.id,i.project_id,i.author_id,i.assignee_id,i.status_id,i.deleted_at,i.archived_at FROM (${visible.sql}) i
       ), subjects AS MATERIALIZED (
        SELECT i.id,p.permission_scheme_id,p.archived,p.lead_id,i.deleted_at,i.archived_at,
          w.status_properties->i.status_id::text AS properties,
          ${actor.anonymous ? `permission_subjects(${user},p.id,${admin})` : this.issueSubjects(user,admin,'p','i')} AS tokens
        FROM target i JOIN projects p ON p.id=i.project_id
        LEFT JOIN workflow_schemes w ON w.project_id=p.id
        ${projectFilter}
       )
       SELECT i.id,array_agg(r.action ORDER BY r.action) AS actions
       FROM subjects i JOIN project_permission_rules r ON r.scheme_id=i.permission_scheme_id
       WHERE r.principals && i.tokens
         AND ${workflowPermissionSql('i.properties','r.action',workflowTokens)}
       ${readState}
       ${intent === 'read' ? '' : `AND (NOT i.archived OR r.action=ANY(${readActionsSql}))`}
       GROUP BY i.id`,
      values,
    );
    return new Map(result.rows.map(row => [row.id, row.actions.filter(action => tokenAllows(actor, action))]));
  }

  private async readIssueActions(
    actor: Actor,
    scope: Required<Pick<Scope,'projectId'|'issueId'>> & Pick<IssueScope,'inactive'>,
    query: Pick<PoolClient, 'query'>,
    intent: 'action' | 'read',
  ) {
    const readState = scope.inactive ? 'AND (i.deleted_at IS NOT NULL OR i.archived_at IS NOT NULL)'
      : intent === 'read' ? "AND i.deleted_at IS NULL AND (i.archived_at IS NULL OR r.action='issue.view')" : '';
    const rows = await this.issueActionRows<{action: Action}>(actor, scope, query, intent === 'read' || scope.inactive === true,
      `${readState} ${intent === 'read' ? '' : `AND (NOT i.archived OR r.action=ANY(${readActionsSql}))`}`);
    return rows.map((row) => row.action).filter(action => tokenAllows(actor, action));
  }

  // The default visibility with inactive issues is the live visibility without the live filter, so
  // one read of the granted actions and the issue state answers both the read and the action intent.
  private async readIssueActionStates(
    actor: Actor,
    scope: Required<Pick<Scope,'projectId'|'issueId'>>,
    query: Pick<PoolClient, 'query'>,
  ) {
    const rows = await this.issueActionRows<{action: Action; deleted: boolean; issueArchived: boolean; projectArchived: boolean}>(
      actor, scope, query, true, '',
      'i.deleted_at IS NOT NULL AS deleted,i.archived_at IS NOT NULL AS "issueArchived",i.archived AS "projectArchived"',
    );
    const granted = rows.filter(({action, deleted}) => !deleted && tokenAllows(actor, action));
    return {
      read: granted.filter(({action, issueArchived}) => !issueArchived || action === 'issue.view').map(({action}) => action),
      action: granted.filter(({action, issueArchived, projectArchived}) => !issueArchived &&
        (!projectArchived || projectReadActions.has(action))).map(({action}) => action),
    };
  }

  private async issueActionRows<Row>(
    actor: Actor,
    scope: Required<Pick<Scope,'projectId'|'issueId'>>,
    query: Pick<PoolClient, 'query'>,
    includeInactive: boolean,
    filters: string,
    columns = '',
  ) {
    // The card already supplies its project. Anchor its primary key, then resolve
    // view grants in that scheme before collecting its legacy and extension actions.
    const visible = visibility === defaultIssueVisibility ? {
      sql: `SELECT i.* FROM (${issueAccessRow('$4')} OFFSET 0) i
        WHERE ${issueVisibilityFilter('$1','$2',"'issue.view'",includeInactive,undefined,false,false,{project:'$3'})}`,
      values: [actor.id,actor.sysadmin,scope.projectId,scope.issueId],
    } : visibility(this, actor, includeInactive);
    const scopedTarget = constrainIssueReadScope(actor, {sql: 'SELECT * FROM target', values: visible.values});
    const values = [...scopedTarget.values];
    const user = '$' + values.push(actor.id);
    const admin = '$' + values.push(actor.sysadmin);
    const project = '$' + values.push(scope.projectId);
    const issue = '$' + values.push(scope.issueId);
    const workflowTokens = actor.anonymous ? 'i.tokens' : `(i.tokens || ${workflowLeadSql(user,'i.lead_id')})`;
    const result = await query.query<Row & QueryResultRow>(
      // Resolve the unique issue ID before adding the caller's project predicates.
      // With stale statistics those predicates could choose an index that scans the whole project.
      `WITH target AS MATERIALIZED (
        SELECT i.project_id,i.author_id,i.assignee_id,i.status_id,i.deleted_at,i.archived_at FROM (${visible.sql}) i
        WHERE i.id=${issue} LIMIT 1
       ), subjects AS MATERIALIZED (
        SELECT p.permission_scheme_id,p.archived,p.lead_id,i.deleted_at,i.archived_at,
          w.status_properties->i.status_id::text AS properties,
          ${actor.anonymous ? `permission_subjects(${user},p.id,${admin})` : this.issueSubjects(user,admin,'p','i')} AS tokens
        FROM (${scopedTarget.sql}) i JOIN projects p ON p.id=i.project_id
        LEFT JOIN workflow_schemes w ON w.project_id=p.id
        WHERE i.project_id=${project}
       )
       SELECT r.action${columns ? ',' + columns : ''} FROM subjects i JOIN LATERAL (
         SELECT r.action,r.principals FROM project_permission_rules r WHERE r.scheme_id=i.permission_scheme_id OFFSET 0
       ) r ON TRUE
       WHERE r.principals && i.tokens
         AND ${workflowPermissionSql('i.properties','r.action',workflowTokens)}
       ${filters}
       ORDER BY r.action`,
      values,
    );
    return result.rows;
  }

  async lockPermissionChanges(query: PoolClient, mode: 'shared' | 'exclusive' = 'exclusive',
    options: {waitUntilTransactionDeadline?: boolean; trackRowsOnly?: boolean} = {}) {
    if (mode === 'exclusive' && options.waitUntilTransactionDeadline) {
      // An exclusive waiter in PostgreSQL's queue blocks new shared holders.
      // Retry under the enclosing transaction deadline without joining that queue.
      for (;;) {
        const {rows:[attempt]} = await query.query<{locked:boolean}>('SELECT pg_try_advisory_xact_lock(740301) AS locked');
        if (attempt?.locked) {
          if (!options.trackRowsOnly) await advancePermissionEpoch(query);
          return;
        }
        await delay(50);
      }
    }
    await query.query(mode === 'shared'
      ? 'SELECT pg_advisory_xact_lock_shared(740301)'
      : 'SELECT pg_advisory_xact_lock(740301)');
    if (mode === 'exclusive' && !options.trackRowsOnly) await advancePermissionEpoch(query);
  }

  async systemRoleChanged(tx: Transaction) {
    const { rows } = await tx.client.query<{ id: string }>(
      `SELECT p.id FROM projects p WHERE EXISTS (
        SELECT 1 FROM project_permission_rules r WHERE r.scheme_id=p.permission_scheme_id AND 'sysadmin'=ANY(r.principals)
      )`,
    );
    for (const { id: projectId } of rows)
      tx.publish({ type: 'permissions.changed', payload: { projectId } });
  }

  async managedProjects(query: PoolClient, userId: string) {
    return this.projectsManagedBy(query, [userId]);
  }

  async projectsManagedBy(query: PoolClient, userIds: readonly string[]) {
    if (!userIds.length) return [];
    const {rows} = await query.query<{id: string}>(
      `SELECT p.id FROM projects p JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id
       WHERE r.action='permissions.manage' AND EXISTS(
         SELECT FROM users u WHERE u.id=ANY($1::uuid[]) AND r.principals && permission_subjects(u.id,p.id,u.sysadmin)
       )`, [userIds]);
    return rows.map(row => row.id);
  }

  async requireRoleGrant(actor: Actor, projectId: string, role: string, query: PoolClient) {
    if (actor.sysadmin) return;
    const grant = await query.query(
      `SELECT 1 FROM projects p JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id
       WHERE p.id=$1 AND r.action='permissions.manage' AND $2=ANY(r.principals)`,
      [projectId, 'role:' + role]);
    if (grant.rowCount) await this.requireProject(actor, 'permissions.manage', projectId, query);
  }

  async projectsWithoutManagers(query: PoolClient, projectIds: readonly string[]) {
    if (!projectIds.length) return [];
    const {rows} = await query.query<{id: string; key: string}>(
      `SELECT p.id,p.key FROM projects p WHERE p.id=ANY($1::uuid[]) AND NOT EXISTS (
        SELECT 1 FROM users u JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id
        AND r.action='permissions.manage' WHERE ${selectablePerson('u')} AND r.principals && permission_subjects(u.id,p.id,u.sysadmin)
      ) ORDER BY p.key`,
      [projectIds],
    );
    return rows;
  }

  async assertManagers(query: PoolClient, projectIds: string[]) {
    const missing = await this.projectsWithoutManagers(query, projectIds);
    if (missing.length)
      throw new ApiError(
        409,
        'CONFLICT',
        {template: 'Projects must retain a permissions administrator: {value}', value: missing.map(p => p.key).join(', ')},
      );
  }

  async projectActions(
    actor: Actor,
    projectIds: readonly string[],
    query: Pick<PoolClient, 'query'> = this.db.pool,
  ) {
    const allowed = this.accessibleProjects(actor);
    const result = await query.query<{ id: string; actions: Action[] }>(
      `SELECT id,actions FROM (${allowed.sql}) allowed WHERE id=ANY($4::uuid[])`,
      [...allowed.values, projectIds],
    );
    return new Map(result.rows.map((row) => [row.id, row.actions]));
  }

  async projectActionRecipients(
    action: Action, projectId: string, query: Pick<PoolClient, 'query'> = this.db.pool,
  ) {
    const {rows} = await query.query<{id: string; sysadmin: boolean}>(
      `SELECT u.id,u.sysadmin FROM users u JOIN projects p ON p.id=$1
      LEFT JOIN ${projectPermissionTable(action)} r ON r.scheme_id=p.permission_scheme_id AND r.action=$2
      WHERE ${selectablePerson('u')} AND NOT u.service_account AND NOT p.archived
        AND (r.principals && permission_subjects(u.id,p.id,u.sysadmin) OR
          ($3 AND NOT EXISTS(SELECT FROM policy_guests guest WHERE guest.user_id=u.id)
            AND u.id IN (
              SELECT m.user_id FROM directory_global_grant_groups g JOIN permission_effective_group_members m USING(group_id)
              WHERE g.action='permission-directory.product.admin'
            ))) ORDER BY u.id`, [projectId, action, productAdminProjectActions.has(action)],
    );
    return rows;
  }

  // Catalogue pages check current assignment rights for just the referenced active users.
  can(userIds: readonly string[], action: 'issue.assignable', scope: {projectId: string},
    query?: Pick<PoolClient, 'query'>): Promise<ReadonlySet<string>>;
  can(actor:Actor,action:BatchIssueAction,scope:IssueBatchScope,
    query:Pick<PoolClient,'query'>,intent?:AccessIntent):Promise<ReadonlySet<string>>;
  can(actor: Actor, action: Action, scope?: IssueScope, query?: Pick<PoolClient, 'query'>, intent?: AccessIntent): Promise<boolean>;
  async can(
    actor: Actor | readonly string[],
    action: Action,
    scope: IssueScope | IssueBatchScope = {},
    query: Pick<PoolClient, 'query'> = this.db.pool,
    intent: AccessIntent = 'action',
  ): Promise<boolean | ReadonlySet<string>> {
    if (!('id' in actor)) {
      if (!actor.length) return new Set<string>();
      trackPermissionPeople(query, scope, actor);
      const {rows} = await query.query<{id: string}>(
        `SELECT u.id FROM projects p JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id
         JOIN users u ON u.id=ANY($1::uuid[]) AND u.active
         WHERE p.id=$2 AND r.action=$3 AND NOT p.archived AND ${projectPermission('u.id', 'u.sysadmin')}`,
        [actor, scope.projectId, action],
      );
      return new Set(rows.map(({id}) => id));
    }
    if ('issueIds' in scope) {
      for (const issueId of scope.issueIds) trackPermissionPeople(query, {projectId:scope.projectId,issueId}, [actor.id]);
      if (visibility !== defaultIssueVisibility) trackUnscopedPermissions(query);
      return this.issueBatchGrant(actor,action,scope,query,intent);
    }
    trackPermissionPeople(query, scope, [actor.id]);
    if (scope.issueId && visibility !== defaultIssueVisibility) trackUnscopedPermissions(query);
    if (!tokenAllows(actor, action, intent === 'write')) return false;
    if (scope.projectId && actor.readProjectId && actor.readProjectId!==scope.projectId.toLowerCase()) return false;
    if (scope.projectId && actor.token?.pluginProjectIds && !actor.token.pluginProjectIds.includes(scope.projectId.toLowerCase())) return false;
    const cache =
      query === this.db.pool ? this.requestCache.get(actor) : undefined;
    const key = [action, scope.projectId, scope.issueId, scope.inactive, intent].join('/');
    const previous = cache?.get(key);
    if (previous) return previous;
    const decision = this.evaluate(actor, action, scope, query, intent);
    cache?.set(key, decision);
    return decision;
  }

  private async issueBatchGrant(actor:Actor,action:Action,{projectId,issueIds}:IssueBatchScope,query:Pick<PoolClient,'query'>,intent:AccessIntent) {
    if (!issueIds.length || !tokenAllows(actor,action,intent==='write')) return new Set<string>();
    const visible = this.visibleIssues(actor);
    const values = [...visible.values];
    const project = '$'+values.push(projectId);
    const ids = '$'+values.push([...issueIds]);
    const user = '$'+values.push(actor.id);
    const admin = '$'+values.push(actor.sysadmin);
    const right = '$'+values.push(action);
    const {rows} = await query.query<{id:string}>(
      `WITH project_grant AS MATERIALIZED (
         SELECT r.principals,permission_subjects(${user},p.id,${admin}) AS tokens
         FROM projects p JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id AND r.action=${right}
         WHERE p.id=${project} ${requiresActiveProject(action,intent) ? 'AND NOT p.archived' : ''}
       ) SELECT i.id FROM (${visible.sql}) i CROSS JOIN project_grant g
       WHERE i.project_id=${project} AND i.id=ANY(${ids}::uuid[]) AND (g.principals && g.tokens
         ${actor.anonymous ? '' : `OR (i.author_id=${user} AND 'author'=ANY(g.principals))
            OR (i.assignee_id=${user} AND 'assignee'=ANY(g.principals))`})`,values,
    );
    const granted=rows.map(({id})=>id);
    return action==='issue.edit'?this.workflowAllowedIssues(actor,action,projectId,granted,query):new Set(granted);
  }

  private async evaluate(
    actor: Actor,
    action: Action,
    scope: IssueScope,
    query: Pick<PoolClient, 'query'>,
    intent: AccessIntent,
  ): Promise<boolean> {
    const rule = actionRules[action];
    const needsActive = scope.projectId && requiresActiveProject(action, intent);
    // Let the project grant check read the archive flag in the same row. The
    // issue-scoped and special grants still use their own admission paths.
    const grantChecksArchive = needsActive && rule.scope === 'project' && !scope.issueId &&
      action !== 'issue.view' && !productAdminProjectActions.has(action);
    if (needsActive && !grantChecksArchive && await this.isProjectArchived(scope.projectId!, query))
      return false;
    const requestActor = this.requestCache.has(actor) && query === this.db.pool;
    const consultDirectory = (actor.sysadmin && rule.scope === 'global' && rule.sysadmin) ||
      action === 'mfa.admin.verify' || action === 'permission-directory.admin' || groupConfiguredActions.has(action) ||
      productAdminGlobalActions.has(action) || productAdminProjectActions.has(action);
    const relevant = !requestActor && consultDirectory && !actor.anonymous
      ? await this.currentDirectoryActor(actor, query) : actor;
    if (!relevant) return false;
    if (rule.scope === 'global') {
      if (!this.globalActions(relevant).includes(action)) {
        const fallback = rule.projectFallback;
        return !!fallback && await this.canInAnyProject(actor, fallback, 'read', query);
      }
      if (actor.anonymous) return !!(await query.query(
        'SELECT FROM policy_settings WHERE anonymous',
      )).rowCount;
      if (requestActor || consultDirectory) return true;
      return !!(
        await query.query('SELECT 1 FROM users WHERE id=$1 AND active AND directory_product_allowed(users)', [
          actor.id,
        ])
      ).rowCount;
    }
    if (!scope.projectId) return false;
    if (!scope.issueId && productAdminProjectActions.has(action) && productAdministrator(relevant)) {
      return !!(await query.query('SELECT 1 FROM projects WHERE id=$1 AND trashed_at IS NULL', [scope.projectId])).rowCount;
    }
    if (action === 'project.restore') {
      const {rows: [project]} = await query.query<{archived: boolean; allowed: boolean}>(
        `SELECT archived,${restoreAllowed('permission_subjects($1,id,$2)')} AS allowed FROM projects WHERE id=$3 AND trashed_at IS NULL`,
        [actor.id, actor.sysadmin, scope.projectId],
      );
      if (!project) return false;
      if (project.archived) return !!project.allowed;
      return this.evaluate(actor, 'project.update', scope, query, 'read');
    }
    if (scope.issueId)
      return (
        await this.issueActions(
          actor,
          { issueId: scope.issueId, projectId: scope.projectId, inactive:scope.inactive },
          query,
          intent === 'read' ? 'read' : 'action',
        )
      ).includes(action);
    const { rowCount } = await query.query(
      `SELECT 1 FROM projects p JOIN ${projectPermissionTable(action)} r ON r.scheme_id=p.permission_scheme_id
       WHERE p.id=$3 AND r.action=$4 AND ${projectPermission('$1', '$2')}
         ${grantChecksArchive ? 'AND NOT (p.archived AND p.trashed_at IS NULL)' : ''}`,
      [actor.id, actor.sysadmin, scope.projectId, action],
    );
    if (rowCount || action !== 'issue.view') return !!rowCount;
    const visible = this.visibleIssues(actor);
    return !!(
      await query.query(
        `SELECT 1 FROM (${visible.sql}) i WHERE i.project_id=$${visible.values.length + 1} LIMIT 1`,
        [...visible.values, scope.projectId],
      )
    ).rowCount;
  }

  async currentDirectoryActor(actor: Actor, query: Pick<PoolClient, 'query'>) {
    const {rows: [current]} = await query.query<Pick<Actor, 'sysadmin' | 'directoryActions' | 'guest'>>(
      `SELECT sysadmin,directory_actions(u) AS "directoryActions",
        EXISTS(SELECT FROM policy_guests WHERE user_id=u.id) AS guest
        FROM users u WHERE u.id=$1 AND ${selectablePerson('u')} AND directory_product_allowed(u)`, [actor.id],
    );
    if (!current) return null;
    return {...actor, ...current, sysadmin: actor.sysadmin && current.sysadmin};
  }

  async canInAnyProject(actor: Actor, action: Action, intent: 'action' | 'read' = 'action',
    query: Pick<PoolClient, 'query'> = this.db.pool) {
    const allowed = this.accessibleProjects(actor, action, intent);
    return !!(
      await query.query(
        `SELECT 1 FROM (${allowed.sql}) allowed LIMIT 1`,
        allowed.values,
      )
    ).rowCount;
  }

  requireIssueCreation(actor: Actor, projectId: string, query: PoolClient) {
    // The creation service already holds the project configuration lock, which guards the import workspace.
    return this.requireProject(actor, 'issue.create', projectId, query, undefined, 'action', undefined, {checkImport:true});
  }

  async requireProject(
    actor: Actor,
    action: Action,
    projectId: string,
    query: Pick<PoolClient, 'query'> = this.db.pool,
    issueId?: string,
    intent: AccessIntent = 'action',
    inactive?: true,
    options?: {checkImport: true},
  ) {
    if (actor.token?.pluginProjectIds && !actor.token.pluginProjectIds.includes(projectId.toLowerCase()))
      throw resourceNotFound();
    const scope = { projectId, issueId, inactive };
    const activeRequired = requiresActiveProject(action, intent);
    const importPending = query !== this.db.pool && activeRequired
      ? await this.lockProjectArchive(query, projectId, 'shared', options?.checkImport)
      : false;
    if (await this.can(actor, action, scope, query, intent)) return assertProjectImportIdle(importPending);
    if (issueId && (inactive || !(await this.can(actor, 'issue.view', scope, query))))
      throw resourceNotFound();
    if ((activeRequired || action === 'project.restore') && await this.isProjectArchived(projectId, query) && (
      issueId ||
      await this.can(actor, 'project.view', scope, query) ||
      await this.can(actor, 'project.settings.view', scope, query) ||
      await this.can(actor, action, scope, query, 'read')
    )) throw new ApiError(409, 'PROJECT_ARCHIVED', 'Project is archived and read-only');
    if (
      action === 'project.view' ||
      (!issueId && !(await this.can(actor, 'project.view', scope, query)))
    )
      throw notFound('Project');
    throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
  }

  async isProjectArchived(projectId: string, query: Pick<PoolClient, 'query'> = this.db.pool) {
    const {rows: [project]} = await query.query<{archived: boolean}>('SELECT archived FROM projects WHERE id=$1 AND trashed_at IS NULL', [projectId]);
    return project?.archived ?? false;
  }

  async lockProjectArchive(query: Pick<PoolClient, 'query'>, projectId: string, mode: 'shared' | 'exclusive' = 'shared',
    checkImport = false) {
    const lock = mode === 'shared' ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock';
    const {rows:[state]} = await query.query<{pending?: boolean}>(
      `SELECT ${lock}(hashtextextended('taskcup.project.archive:' || $1::uuid::text, 0))
        ${checkImport ? `, ${projectImportPendingSql} AS pending` : ''}`, [projectId]);
    return state?.pending ?? false;
  }

  async resolveScope(parameter: string, value: unknown, query: Pick<PoolClient, 'query'> = this.db.pool) {
    const resolve = projectScopeResolver(parameter);
    if (!resolve)
      throw new ApiError(403, 'FORBIDDEN', 'Missing project scope resolver');
    const id = await resolve(value, {pool:query});
    if (!id) throw resourceNotFound();
    return typeof id === 'string' ? { projectId: id, issueId: undefined, inactive: undefined } : id;
  }
}

// Project people are direct members and holders of role assignments, including through groups.
export function projectRoleHoldersSql(project: string, role?: string) {
  const memberRole = role ? ' AND m.role::text=' + role : '';
  const assignedRole = role ? ' AND a.role_id=' + role : '';
  const holders = `SELECT m.user_id FROM project_members m WHERE m.project_id=${project}${memberRole}
    UNION SELECT coalesce(a.user_id,g.user_id) FROM permission_assignments a
      LEFT JOIN permission_effective_group_members g ON g.group_id=a.group_id
    WHERE a.project_id=${project}${assignedRole} AND coalesce(a.user_id,g.user_id) IS NOT NULL`;
  if (!role) return holders;
  return `SELECT roster.user_id FROM (${holders}) roster WHERE NOT EXISTS (
      SELECT FROM policy_guests guest WHERE guest.user_id=roster.user_id
        AND (guest.project_id<>${project} OR ${role}='admin')
    ) UNION SELECT guest.user_id FROM policy_guests guest WHERE guest.project_id=${project} AND ${role}='viewer'`;
}

export function permissionGroupMembersSql(groupId: string) {
  return `SELECT m.user_id FROM permission_effective_group_members m WHERE m.group_id=${groupId}`;
}

export function readablePermissionGroupMembersSql(group: string, actor: string) {
  return `SELECT gm.user_id FROM permission_effective_group_members gm JOIN permission_groups g ON g.id=gm.group_id
    WHERE g.id=coalesce((SELECT id FROM permission_groups WHERE name=${group}),
      (SELECT group_id FROM permission_group_aliases WHERE name=${group})) AND EXISTS (
      SELECT 1 FROM permission_effective_group_members own WHERE own.group_id=g.id AND own.user_id=${actor}
    )`;
}
