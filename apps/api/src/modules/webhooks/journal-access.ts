import {allReadersAllowed,journalDirectoryAccess,notificationJournalCases} from './site-journal-access';
import {commentEventSnapshotSql,commentIssueKeys} from '../../core/comment-audience';
import {shownSince} from '../customfields';
import {commentAudienceSql,commentHistoryAudienceSql} from '../issues';
import { type Action, type Actor, type WebhookAttempt, type WebhookTransport, type StoredWebhookPayload, storedWebhookPayloadSchema } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { AccessService, visibleIssues } from '../../core';
import { siteBaseUrl } from '../../core/site-settings';
import { canReadBoardEvent, eventBoardFilter } from '../boards';
import { planVisible } from '../plans';
import {homeProjectJournalFilter,visibleHomeProjectObjects} from './goals-payload';
import {archiveTargetsSql, deletedTargetsSql, visibleMoveSources} from './issue-move';
import { isLinkEvent, visibleLinkTarget } from './link-access';
import { canReadTeamFields } from './team-fields';
import {commentBatchTargetAudienceSql,commentTargetAudienceSql,commentWebhookEventSql} from './comment-target';
import { readableWorklog } from '../worklog';
import {securityAlertVisibility} from '../security-detect';
import {securityChatPayload} from './chat-payload';
import {visiblePlanObjects} from './feature-payload';
import {visibleSecurityAlerts} from './security-payload';

type Connection = Pick<PoolClient,'query'>;
type Fragment = {sql: string; values: readonly unknown[]};
type WebhookObject = StoredWebhookPayload['objects'][number];
type IssueObject = Extract<WebhookObject,{kind:'issue'}>;

const liveWorklogEvent = (event: string) => `${event} IN ('worklog.created','worklog.updated')`;
const liveWorklog = (target: string, issue: string) => `EXISTS (
  SELECT 1 FROM worklog_entries w WHERE w.id=(${target}->>'worklogId')::uuid
    AND w.issue_id=${issue} AND w.restriction IS NULL
)`;

function readableCommentTarget(readers:JournalReaders, params:unknown[], target:string, event:string, batch?:string, admission?:'journal') {
  const ids = '$' + params.push(readers.map(actor=>actor.id));
  const readable = batch ? commentBatchTargetAudienceSql(batch,target,event,'reader.id') : commentTargetAudienceSql(target,event,'reader.id');
  const permitted = `NOT EXISTS (SELECT FROM unnest(${ids}::uuid[]) reader(id) WHERE NOT ${readable})`;
  if (admission !== 'journal' || !batch) return permitted;
  // A moderated public comment leaves a delivery record. Its attempt body still
  // goes through the live comment and redaction checks before it can be read.
  const keys = commentIssueKeys('reader.id',`(${target}->>'issueId')::uuid`);
  return `(${permitted} OR EXISTS (
    SELECT FROM query_comment_activity a WHERE a.comment_id=(${target}->>'commentId')::uuid
      AND a.issue_id=(${target}->>'issueId')::uuid AND a.kind='deleted' AND a.moderated_public_withdrawal
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(${batch}) peer
        CROSS JOIN unnest(${ids}::uuid[]) reader(id) WHERE peer->>'commentId'=${target}->>'commentId'
          AND NOT (${commentEventSnapshotSql("peer->'commentAccess'",keys)}
            AND ${commentEventSnapshotSql("peer->'commentNextAccess'",keys)}))
  ))`;
}

export type JournalReaders = readonly [Actor, ...Actor[]];

export function journalReaders(manager: Actor, deliveryActor: Actor | undefined): JournalReaders | undefined {
  if (!deliveryActor) return;
  return manager.id === deliveryActor.id && manager.sysadmin === deliveryActor.sysadmin && !manager.token && !deliveryActor.token
    ? [manager] : [manager, deliveryActor];
}

function bind(fragment: Fragment, params: unknown[]) {
  const start = params.length;
  params.push(...fragment.values);
  return fragment.sql.replace(/\$(\d+)/g, (_, index: string) => '$' + (start + Number(index)));
}

function readableIssues(access: AccessService, readers: JournalReaders, params: unknown[], deleted: boolean) {
  const [first,...other] = readers.map(actor => `(${bind(visibleIssues(access,actor,deleted),params)})`);
  return `SELECT i.id,i.project_id,i.type_id,i.deleted_at,i.archived_at FROM ${first} i ${other.map((source,index) =>
    `JOIN ${source} r${index} ON r${index}.id=i.id`,
  ).join(' ')}`;
}

// Apply visibility before the signed cursor so hidden objects do not create
// gaps, empty pages or a visible "next" marker in the journal.
export async function journalFilter(access: AccessService, readers: JournalReaders | undefined, params: unknown[], db: Connection) {
  if (!readers) return 'FALSE';
  const issues = readableIssues(access,readers,params,true);
  const projects = (action: Action) => readers.map(actor =>
    `EXISTS (SELECT FROM (${bind(access.accessibleProjects(actor,action,'read'),params)}) p WHERE p.id=d.project_id)`,
  ).join(' AND ');
  const project = projects('project.view');
  const board = projects('board.view');
  const boardAccess = readers.map(actor => eventBoardFilter(access, actor,
    "(target->>'boardId')::uuid", "(target->>'boardFilterId')::uuid", "d.event_type='board.deleted'",
    scope => bind(scope, params),
  )).join(' AND ');
  const configuration = projects('issue-config.project.manage');
  const screens = projects('screens.configure');
  const customFields = projects('customfields.manage');
  const components = projects('components.view');
  const reports = projects('report.view');
  const pages = projects('links.pages.view');
  const manageAccess = projects('project.members.manage');
  const archive = projects('issue-ops.archive');
  const templates = projects('issue-ops.templates.manage');
  const notificationSchemes = projects('notification.manage');
  const projectMail = projects('mail.manage');
  const {readerIds,systemActor,directoryEvents} = await journalDirectoryAccess(access,readers,params,db);
  const securityActor = `EXISTS (SELECT FROM webhook_subscriptions s WHERE s.id=d.subscription_id
    AND s.project_id IS NULL AND s.actor_id=ANY(${readerIds}::uuid[])
    AND s.plugin_installation_id IS NULL AND s.oauth_grant_id IS NULL)`;
  const allowed = (action: Action) => allReadersAllowed(access,readers,action,db);
  const global = async (action: Action) => '$' + params.push(await allowed(action));
  const systemConfiguration = await global('issue-config.manage');
  const systemScreens = await global('screens.manage');
  const workflow = projects('workflow.manage');
  const security = projects('permissions.manage');
  const systemWorkflow = await global('workflow.admin');
  const systemSecurity = await global('permission-levels.admin');
  const oauthAllowed = await global('oauth.manage');
  const ssoAllowed = await global('sso.manage');
  const policiesAllowed = await global('policies.manage');
  const siteAllowed = await global('admin-settings.manage');
  const apiLimitsAllowed = await global('api-limits.inspect');
  const observabilityAllowed = await global('observability.view');
  const mcpAllowed = await global('mcp.manage');
  const pushAllowed = await global('push.admin');
  const auditAllowed = await global('audit.view');
  const canReadAlerts = await allowed('security-detect.view');
  const alertsAllowed = '$' + params.push(canReadAlerts);
  const readableAlerts = canReadAlerts && readers.map(actor =>
    `(${securityAlertVisibility(access,actor,value=>'$'+params.push(value))})`).join(' AND ');
  const notificationCases = await notificationJournalCases(project,projectMail,notificationSchemes,systemActor,global);
  const transfers = projects('site-export.project.manage');
  const siteExportsAllowed = await global('site-export.view');
  const dashboardAllowed = await global('dashboard.system.manage');
  const classification = projects('issue.view');
  const automationProject=projects('automation.manage');
  const automationAllowed = await global('automation.admin');
  const automationAudience=`NOT EXISTS (SELECT FROM unnest(${readerIds}::uuid[]) AS reader(id)
    WHERE ${readableWorklog('r.worklog_restriction','reader.id','r.project_id')} IS NOT TRUE)`;
  const systemFields = await global('customfields.global');
  const teamsAllowed = await global('teams.admin');
  let canReadPlans = true;
  const agentProject=projects('ai-agents.manage');
  for (const actor of readers)
    canReadPlans = canReadPlans && !actor.guest && await access.can(actor,'plans.view',{},db,'read');
  const planAccess = canReadPlans
    ? readers.map(actor => planVisible('$' + params.push(actor.id), "target->>'operation'='deleted'")).join(' AND ')
    : 'FALSE';
  const departures = visibleMoveSources(access, readers, 'd.targets', value => '$' + params.push(value), 'd.project_id');
  const commentTarget = readableCommentTarget(readers,params,'target','d.event_type','d.targets','journal');
  const automationComment = readableCommentTarget(readers,params,"(r.context->'commentSource')","(r.context->'commentSource'->>'event')");
  const homeProjectFilter = await homeProjectJournalFilter(access,readers,params,db);
  return `CASE
    ${homeProjectFilter}
    WHEN d.event_type='ai-agents.profile.changed' THEN ${project} AND ${agentProject}
    WHEN d.event_type LIKE 'automation.%' THEN
      (CASE WHEN d.project_id IS NULL THEN ${automationAllowed}::boolean ELSE ${automationProject} END)
      AND (d.event_type<>'automation.run.finished' OR NOT EXISTS (
        SELECT FROM jsonb_array_elements(d.targets) t JOIN automation_runs r ON r.id=(t->>'runId')::uuid
        WHERE NOT ${automationComment} OR (r.worklog_restriction IS NOT NULL AND NOT (${automationAudience}))
          OR (r.issue_id IS NOT NULL AND NOT EXISTS(SELECT FROM (${issues}) v WHERE v.id=r.issue_id))
          OR EXISTS (SELECT FROM jsonb_array_elements(r.trace) step WHERE step->>'issueId' IS NOT NULL
            AND NOT EXISTS(SELECT FROM (${issues}) v WHERE v.id=(step->>'issueId')::uuid))))
    ${directoryEvents.join('\n    ')}
    WHEN d.event_type='access-requests.resolved' THEN ${project} AND ${manageAccess}
      AND (cardinality(d.issue_ids)=0 OR EXISTS (
        SELECT FROM (${issues}) i WHERE i.id=ANY(d.issue_ids) AND i.project_id=d.project_id AND i.deleted_at IS NULL))
    WHEN d.event_type='policies.classification.changed' THEN ${project} AND ${classification}
    WHEN d.event_type IN ('audit.entry.recorded','audit.settings.changed')
      THEN ${auditAllowed}::boolean AND d.project_id IS NULL AND ${securityActor}
    WHEN d.event_type='security-detect.alert.changed'
      THEN ${alertsAllowed}::boolean AND d.project_id IS NULL AND ${securityActor} AND EXISTS (
        SELECT FROM jsonb_array_elements(d.targets) target JOIN security_detect_alerts a ON a.id=(target->>'alertId')::uuid
        WHERE ${readableAlerts||'FALSE'}
      )
    WHEN d.event_type IN ('security-detect.rule.changed','security-detect.retroscan.changed')
      THEN ${alertsAllowed}::boolean AND d.project_id IS NULL AND ${securityActor}
    ${notificationCases}
    WHEN d.event_type='site-export.project.imported' THEN ${project} AND ${transfers}
    WHEN d.event_type LIKE 'site-export.%' THEN d.project_id IS NULL AND ${siteExportsAllowed}::boolean AND ${systemActor}
    WHEN d.event_type='dashboard.system.changed' THEN d.project_id IS NULL AND ${dashboardAllowed}::boolean AND ${systemActor}
    WHEN d.event_type='api-limits.changed' THEN ${apiLimitsAllowed}::boolean AND d.project_id IS NULL AND ${systemActor}
    WHEN d.event_type LIKE 'oauth.%' OR d.event_type LIKE 'sso.%' OR d.event_type IN ('policies.settings.changed','policies.guest.changed','admin-settings.changed','mcp.settings.changed')
      THEN CASE WHEN d.event_type='mcp.settings.changed' THEN ${mcpAllowed}::boolean WHEN d.event_type LIKE 'oauth.%' THEN ${oauthAllowed}::boolean WHEN d.event_type LIKE 'sso.%' THEN ${ssoAllowed}::boolean WHEN d.event_type='admin-settings.changed' THEN ${siteAllowed}::boolean ELSE ${policiesAllowed}::boolean END AND d.project_id IS NULL
      AND ${systemActor}
    WHEN d.event_type='push.policy.changed' THEN ${pushAllowed}::boolean AND d.project_id IS NULL AND ${systemActor}
    WHEN d.event_type LIKE 'observability.%' THEN ${observabilityAllowed}::boolean AND d.project_id IS NULL
      AND (d.event_type<>'observability.export.changed' OR EXISTS (
        SELECT FROM jsonb_array_elements(d.targets) target
        JOIN observability_exports x ON x.id=(target->>'observabilityId')::uuid
        WHERE x.owner_id=ALL(${readerIds}::uuid[])
      ))
    WHEN d.event_type='webhook.test' THEN true
    WHEN cardinality(d.issue_ids)>0 THEN EXISTS (
      SELECT FROM (${issues}) i WHERE i.id=ANY(d.issue_ids) AND i.project_id=d.project_id
        AND (i.deleted_at IS NULL OR d.event_type='issue.deleted'
          OR (d.event_type='bulk.completed' AND ${deletedTargetsSql('d.targets','i.id')}))
        AND (i.archived_at IS NULL OR d.event_type='issue-ops.archived' OR ${archiveTargetsSql('d.targets','i.id')})
        AND (NOT (${liveWorklogEvent('d.event_type')}) OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(d.targets) target(item) WHERE ${liveWorklog('target.item', 'i.id')}
        ))
        AND (NOT (${commentWebhookEventSql('d.event_type')}) OR EXISTS (
          SELECT FROM jsonb_array_elements(d.targets) target WHERE target->>'issueId'=i.id::text AND ${commentTarget}
        ))
        AND (d.event_type NOT IN ('issue.link.added','issue.link.deleted')
          OR ${visibleLinkTarget(issues, 'd.targets', 'i.id', "d.event_type='issue.link.deleted'")})
    ) OR (d.event_type IN ('issue.deleted','issue.updated','bulk.completed') AND EXISTS (${departures}))
    WHEN d.event_type='screens.catalogue.changed' THEN d.project_id IS NULL AND ${systemScreens}::boolean
    WHEN d.event_type='screens.project.changed' THEN ${project} AND ${screens}
    WHEN d.event_type='issue-config.catalogue.changed' THEN ${systemConfiguration}::boolean
    WHEN d.event_type IN ('teams.changed','teams.hierarchy.changed') THEN ${teamsAllowed}::boolean AND d.project_id IS NULL
    WHEN d.event_type='plans.changed' THEN d.project_id IS NULL AND EXISTS (
      SELECT FROM jsonb_array_elements(d.targets) target JOIN plans p ON p.id=(target->>'planId')::uuid WHERE ${planAccess})
    WHEN d.event_type='issue-config.project.changed' THEN ${project} AND ${configuration}
    WHEN d.event_type IN ('customfields.context.changed','customfields.configuration.changed','customfields.definition.changed','customfields.values.backfilled')
      THEN CASE WHEN d.project_id IS NULL THEN ${systemFields}::boolean ELSE ${customFields} END
    WHEN d.event_type='issue-ops.bulk.archived' THEN ${project} AND ${archive}
    WHEN d.event_type='issue-ops.template.changed' THEN ${project} AND ${templates}
    WHEN d.event_type='workflow.shared.changed' THEN CASE WHEN d.project_id IS NULL THEN ${systemWorkflow}::boolean ELSE ${project} AND ${workflow} END
    WHEN d.event_type='permission-levels.scheme.changed' THEN CASE WHEN d.project_id IS NULL THEN ${systemSecurity}::boolean ELSE ${project} AND ${security} END
    WHEN d.event_type='workflow.published' THEN ${project}
    WHEN d.event_type='components.changed' THEN ${project} AND ${components}
    WHEN d.event_type='report.saved.changed' THEN ${project} AND ${reports}
    WHEN d.event_type='links.changed' THEN ${project} AND ${pages}
    WHEN d.event_type LIKE 'sprint.%' OR d.event_type LIKE 'board.%' THEN ${project} AND ${board}
      AND EXISTS (SELECT FROM jsonb_array_elements(d.targets) target WHERE ${boardAccess})
    WHEN d.event_type IN ('editor.templates.changed','editor.settings.changed') OR d.event_type LIKE 'project.%' THEN ${project}
    ELSE false END`;
}

export function journalReplayTargets(access: AccessService, readers: JournalReaders, params: unknown[]) {
  const visible = readableIssues(access,readers,params,true);
  const departures = visibleMoveSources(access,readers,'o.targets',value => '$'+params.push(value),'o.project_id');
  const commentTarget = readableCommentTarget(readers,params,'target.item','o.event_type','o.targets');
  return `LEFT JOIN LATERAL (
    SELECT array_agg(DISTINCT allowed.id) AS ids, jsonb_agg(allowed.item ORDER BY allowed.ordinality) AS objects
    FROM (
      SELECT i.id,target.item,target.ordinality
      FROM jsonb_array_elements(o.targets) WITH ORDINALITY target(item,ordinality)
      JOIN (${visible}) i ON i.id=(target.item->>'issueId')::uuid
      WHERE i.project_id=o.project_id AND (i.deleted_at IS NULL OR o.event_type='issue.deleted'
        OR (o.event_type='bulk.completed' AND target.item->'deleted'='true'::jsonb))
        AND (i.archived_at IS NULL OR o.event_type='issue-ops.archived' OR target.item->'archived'='true'::jsonb)
        AND (NOT (${liveWorklogEvent('o.event_type')}) OR ${liveWorklog('target.item', 'i.id')})
        AND ${commentTarget}
        AND (o.event_type NOT IN ('issue.link.added','issue.link.deleted')
          OR ${visibleLinkTarget(visible, 'jsonb_build_array(target.item)', 'i.id', "o.event_type='issue.link.deleted'")})
      UNION
      SELECT source.id,source.item,source.ordinality FROM (${departures}) source
      WHERE o.event_type IN ('issue.deleted','issue.updated','bulk.completed')
    ) allowed
  ) readable ON cardinality(o.issue_ids)>0`;
}

function payload(raw: string) {
  try {
    const input: unknown = JSON.parse(raw);
    const parsed = storedWebhookPayloadSchema.safeParse(input);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

const commentHistoryId=(field:string)=>/^comment(?:Body|Visibility|Pin)\.([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(field)?.[1];
const hasCommentText=(comment:IssueObject['comment'])=>comment?.body!==undefined || comment?.bodyDocument!==undefined;

function visibleIssueSnapshot(
  object: IssueObject, applicable: ReadonlySet<string>, projectFields: ReadonlySet<string>,
  projects: ReadonlySet<string>, comments: ReadonlyMap<string,string>, showComponents: boolean, showTeam: boolean, showPriorProject: boolean,
): IssueObject {
  const {customFields,changes,fields,...safe} = object;
  const projectValue = (id: string, value: unknown) => !projectFields.has(id) || value === null ||
    (typeof value === 'string' && projects.has(value));
  const custom = Object.entries(customFields ?? {}).filter(([id, value]) => applicable.has(id) && projectValue(id, value));
  const history = changes?.filter(change => {
    if (change.field === 'components') return showComponents;
    if (change.field === 'team') return showTeam;
    const commentId=commentHistoryId(change.field);
    if (commentId) return comments.get(commentId)===object.id;
    if (!change.field.startsWith('customFields.')) return true;
    const id = change.field.slice(13);
    return applicable.has(id) && projectValue(id, change.before) && projectValue(id, change.after);
  }).map(change => showPriorProject ? change : {...change,before:null});
  const visibleFields = fields && {...fields};
  if (!showComponents && visibleFields) delete visibleFields.componentIds;
  if (!showTeam && visibleFields) delete visibleFields.teamId;
  return {
    ...safe,
    ...(visibleFields ? {fields:visibleFields} : {}),
    ...(custom.length ? {customFields:Object.fromEntries(custom)} : {}),
    ...(history?.length ? {changes:history} : {}),
  };
}

async function readableCommentHistory(db:Connection,readers:JournalReaders,issues:IssueObject[],startedAt:string) {
  const historyIds = [...new Set(issues.flatMap(issue => (issue.changes ?? [])
    .map(change => commentHistoryId(change.field)).filter(id => id !== undefined)))];
  const keys = commentIssueKeys('reader.id','c.issue_id');
  return new Map(historyIds.length ? (await db.query<{id:string;issue_id:string}>(`
    SELECT c.id,c.issue_id FROM issue_comments c WHERE c.id=ANY($1::uuid[])
      AND (c.redacted_at IS NULL OR c.redacted_at<$2::timestamptz)
      AND NOT EXISTS (SELECT FROM unnest($3::uuid[]) reader(id) WHERE
        NOT ${commentAudienceSql('c',keys)} OR EXISTS (
          SELECT FROM issue_history h WHERE h.issue_id=c.issue_id AND h.created_at<=$2::timestamptz
            AND h.field IN ('commentBody.'||c.id,'commentVisibility.'||c.id,'commentPin.'||c.id)
            AND NOT ${commentHistoryAudienceSql('h',keys)}
        )
      )`,[historyIds,startedAt,readers.map(actor=>actor.id)])).rows.map(row=>[row.id,row.issue_id]) : []);
}

async function visibleDevopsObjects(db:Connection,access:AccessService,readers:JournalReaders,objects:WebhookObject[]) {
  const projects = new Set(objects.flatMap(object=>object.kind==='issue' ? [object.projectId] : []));
  const security = new Set(projects);
  for (const projectId of projects) {
    for (const actor of readers) {
      if (!await access.can(actor,'vcs.view',{projectId},db,'read')) return;
      if (!await access.can(actor,'devops.security',{projectId},db,'read')) security.delete(projectId);
    }
  }
  return objects.flatMap<WebhookObject>(object=>{
    if (object.kind!=='issue') return [];
    const development = object.development?.filter(item=>item.kind!=='vulnerability' || security.has(object.projectId));
    return development?.length ? [{...object,development}] : [];
  });
}

async function visibleObjects(
  db: Connection, access: AccessService, readers: JournalReaders, event: StoredWebhookPayload, deliveryId: string, startedAt:string,
) {
  if (event.event === 'devops.changed') {
    const objects = await visibleDevopsObjects(db,access,readers,event.objects);
    if (!objects) return [];
    event = {...event,objects};
  }
  if (event.event === 'security-detect.alert.changed') return visibleSecurityAlerts(db, access, readers, event);
  if (event.event === 'plans.changed') return visiblePlanObjects(db,access,readers,event);
  if (event.event.startsWith('goals.home.')) return visibleHomeProjectObjects(db,readers,event);
  if (event.event === 'access-requests.resolved') {
    const requests = event.objects.flatMap(object => object.kind === 'access-request' ? [object] : []);
    const issueIds = requests.flatMap(object => object.issueId ?? []);
    if (!issueIds.length) return requests;
    const params: unknown[] = [issueIds];
    const readable = readableIssues(access, readers, params, false);
    const visible = new Set((await db.query<{id: string}>(
      `SELECT id FROM (${readable}) i WHERE i.id=ANY($1::uuid[])`, params,
    )).rows.map(row => row.id));
    return requests.filter(object => !object.issueId || visible.has(object.issueId));
  }
  if (event.event==='automation.run.finished') {
    const {readableAutomationRuns} = await import('../automation');
    const ids = event.objects.flatMap(object=>object.kind==='automation-run' ? [object.id] : []);
    let visible = new Set(ids);
    for (const actor of readers) {
      const runs = await readableAutomationRuns(access,db,actor,[...visible]);
      visible = new Set(runs.map(run=>run.id));
    }
    return event.objects.filter(object=>object.kind==='automation-run' && visible.has(object.id));
  }
  if (event.event === 'report.saved.changed') {
    const objects = event.objects.filter(object => object.kind === 'saved-report');
    const allowed = new Set<string>();
    for (const projectId of new Set(objects.map(object => object.projectId))) {
      let visible = true;
      for (const actor of readers) {
        if (!await access.can(actor,'report.view',{projectId},db,'read')) {
          visible = false;
          break;
        }
      }
      if (visible) allowed.add(projectId);
    }
    return objects.filter(object => allowed.has(object.projectId));
  }
  const issues = event.objects.filter((object): object is IssueObject => object.kind === 'issue');
  if (!issues.length) {
    if (!event.event.startsWith('board.') && !event.event.startsWith('sprint.')) return event.objects;
    const {rows: [delivery]} = await db.query<{targets: {boardId: string; boardFilterId?: string}[]}>(
      'SELECT targets FROM webhook_deliveries WHERE id=$1', [deliveryId],
    );
    const targets = new Map(delivery?.targets.map(target => [target.boardId, target]));
    const allowed: WebhookObject[] = [];
    for (const object of event.objects) {
      const boardId = object.kind === 'board' ? object.id
        : object.kind === 'sprint' || object.kind === 'sprint-deletion' ? object.boardId : undefined;
      if (!boardId || !('projectId' in object) || !object.projectId) continue;
      const boardFilterId = targets.get(boardId)?.boardFilterId;
      let visible = true;
      for (const actor of readers)
        if (!await canReadBoardEvent(access, actor, {boardId, projectId: object.projectId, boardFilterId}, db,
          event.event === 'board.deleted')) { visible = false; break; }
      if (visible) allowed.push(object);
    }
    return allowed;
  }
  const params: unknown[] = [issues.map(issue => issue.id),deliveryId,startedAt];
  const readable = readableIssues(access,readers,params, true);
  const targets = '(SELECT targets FROM webhook_deliveries WHERE id=$2)';
  const archive = event.event === 'issue-ops.archived' ? 'TRUE'
    : (event.event === 'issue.updated' || event.event === 'bulk.completed') ? archiveTargetsSql(targets,'i.id') : 'FALSE';
  const deleted = event.event === 'issue.deleted';
  const deletedTarget = event.event === 'bulk.completed' ? deletedTargetsSql(targets,'i.id') : 'FALSE';
  const {rows:[delivery]} = await db.query<{targets: {issueId?:string;movedFrom?:{projectId:string}}[]}>(
    'SELECT targets FROM webhook_deliveries WHERE id=$1', [deliveryId],
  );
  const moved = new Set(delivery?.targets.flatMap(({issueId,movedFrom}) => issueId && movedFrom ? [issueId] : []));
  const moveParams: unknown[] = [JSON.stringify(delivery?.targets ?? [])];
  const moves = new Map(moved.size ? (await db.query<{id:string;key:string;project_id:string}>(
    `SELECT id,key,project_id FROM (${visibleMoveSources(access,readers,'$1::jsonb',value => '$'+moveParams.push(value))}) visible`,
    moveParams,
  )).rows.map(row => [row.id,row]) : []);
  let linkVisibility = '';
  if (isLinkEvent(event.event)) {
    const peers = readableIssues(access, readers, params, event.event === 'issue.link.deleted');
    linkVisibility = ' AND ' + visibleLinkTarget(peers, targets, 'i.id');
  }
  const projectScope = readers.map(actor => 'SELECT id::text FROM (' + bind(access.accessibleProjects(actor, 'project.view', 'read'), params) + ') p')
    .join(' INTERSECT ');
  const {rows} = await db.query<{id:string; project_id:string; applicable:string[]; projectFields:string[]; projects:string[]}>(
    `SELECT i.id,i.project_id,cf.applicable,cf."projectFields",ARRAY(${projectScope}) AS projects
      FROM (${readable}) i CROSS JOIN LATERAL (
        SELECT coalesce(array_agg(d.id::text),'{}') AS applicable,
          coalesce(array_agg(d.id::text) FILTER (WHERE d.kind='project'),'{}') AS "projectFields"
        FROM customfield_definitions d WHERE customfield_visible(d,i.project_id,i.type_id)
          AND ${shownSince('d.id','i.project_id','$3::timestamptz')}
      ) cf WHERE i.id=ANY($1::uuid[]) AND (SELECT id FROM webhook_deliveries WHERE id=$2) IS NOT NULL
        AND (${deleted} OR i.deleted_at IS NULL OR ${deletedTarget})
        AND (${deleted} OR i.archived_at IS NULL OR ${archive})${linkVisibility}`, params,
  );
  const visible = new Map(rows.map(row => [row.id,row]));
  const componentProjects = new Set<string>();
  for (const projectId of new Set(rows.map(row => row.project_id))) {
    let readable = true;
    for (const actor of readers) {
      if (!await access.can(actor, 'components.view', {projectId}, db, 'read')) {
        readable = false;
        break;
      }
    }
    if (readable) componentProjects.add(projectId);
  }
  const commentIds = issues.flatMap(issue => issue.comment ? [issue.comment.id] : []);
  const commentParams: unknown[] = [deliveryId,commentIds,event.event];
  const commentTarget = commentIds.length ? readableCommentTarget(readers,commentParams,'target','$3::text','d.targets') : '';
  const commentTargets = new Map(commentIds.length ? (await db.query<{id:string; issue_id:string}>(
    `SELECT target->>'commentId' AS id,target->>'issueId' AS issue_id FROM webhook_deliveries d,
      jsonb_array_elements(d.targets) target WHERE d.id=$1 AND target->>'commentId'=ANY($2::text[]) AND ${commentTarget}
      AND (NOT (target->>'commentId'=ANY($5::text[])) OR EXISTS (
        SELECT FROM issue_comments c WHERE c.id=(target->>'commentId')::uuid
          AND (c.redacted_at IS NULL OR c.redacted_at<$6::timestamptz)
      ))`,
    [...commentParams,issues.flatMap(issue=>issue.comment && hasCommentText(issue.comment) ? [issue.comment.id] : []),startedAt],
  )).rows.map(row => [row.id,row.issue_id]) : []);
  const commentHistory = await readableCommentHistory(db,readers,issues,startedAt);
  const worklogIds = event.event === 'worklog.deleted' ? [] : issues.flatMap(issue => issue.worklog ? [issue.worklog.id] : []);
  const worklogs = new Map(worklogIds.length ? (await db.query<{id: string; issue_id: string}>(
    'SELECT id,issue_id FROM worklog_entries WHERE id=ANY($1::uuid[]) AND restriction IS NULL', [worklogIds],
  )).rows.map(row => [row.id,row.issue_id]) : []);
  let showTeam = true;
  for (const actor of readers) showTeam = showTeam && await canReadTeamFields(access,actor,db);
  return event.objects.flatMap<WebhookObject>(object => {
    if (object.kind !== 'issue') return [object];
    if (object.comment && commentTargets.get(object.comment.id) !== object.id) return [];
    if (object.worklog && event.event !== 'worklog.deleted' && worklogs.get(object.worklog.id) !== object.id) return [];
    const row = visible.get(object.id);
    const source = moves.get(object.id);
    if (object.projectId === source?.project_id)
      return [{kind:'issue',id:source.id,key:source.key,projectId:source.project_id}];
    return row?.project_id === object.projectId
      ? [visibleIssueSnapshot(object, new Set(row.applicable), new Set(row.projectFields), new Set(row.projects),
        commentHistory,componentProjects.has(object.projectId), showTeam, !moved.has(object.id) || !!source)] : [];
  });
}

export async function readableAttempt(
  db: Connection, access: AccessService, readers: JournalReaders, attempt: WebhookAttempt, deliveryId: string,transport:WebhookTransport='webhook',
): Promise<WebhookAttempt> {
  if (!attempt.requestBody) return {...attempt,responseBody:null};
  const event = payload(attempt.requestBody);
  if (!event) return {...attempt,requestBody:null,responseBody:null};
  const objects = await visibleObjects(db,access,readers,event,deliveryId,attempt.startedAt);
  if (transport!=='webhook') {
    const alerts=objects.filter(object=>object.kind==='security-alert');
    const current=event.event==='webhook.test'||alerts.length
      ? JSON.stringify(securityChatPayload(transport,{event:event.event,objects:alerts},await siteBaseUrl(db))) : null;
    return {...attempt,requestBody:current,responseBody:null};
  }
  const unchanged = objects.length === event.objects.length && objects.every((object,index) => {
    const before = event.objects[index];
    if (object.kind !== 'issue' || before?.kind !== 'issue') return object === before;
    return object.id === before.id && object.comment === before.comment
      && object.fields?.componentIds === before.fields?.componentIds
      && object.fields?.teamId === before.fields?.teamId
      && Object.keys(object.customFields ?? {}).length === Object.keys(before.customFields ?? {}).length
      && (object.changes?.length ?? 0) === (before.changes?.length ?? 0);
  });
  if (unchanged) return attempt;
  // A receiver could have echoed an object or field that is now unavailable.
  return {...attempt,requestBody:objects.length ? JSON.stringify({...event,objects}) : null,responseBody:null};
}
