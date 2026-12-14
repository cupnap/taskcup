import {bulkIssueApprovalRequests, bulkIssueCreations, bulkTaskEvents} from '../../core/issue-event-projection';
import {selectablePerson} from '../../core/selectable-people';
import {siteDirectoryFilter} from '../../core/guest-access';
import {trackPermissionPeople} from '../../core/permission-reads';
import type { CommentEventAccess, DeliveredEvent, NotificationChange, NotificationRules } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { projectRoleHoldersSql, type AccessService } from '../../core';
import {commentEventAudienceSql,commentEventSnapshotSql,commentIssueKeys,commentSubjectKeys} from '../../core/comment-audience';
import { canReadBoardEvent } from '../boards';
import { notificationRecipients, type NotificationDirectory } from './recipients';
import { configuredIssueNotificationKind, issueNotificationStakeholdersBatch } from './issue-stakeholders';
import { readableWorklog, worklogEntryProject, worklogEntryProjectJoin } from '../../core/worklog-read-sql';

export const notificationGroupMs = 120_000;

const silentIssueFields = new Set(['rank', 'sprint']);

type StandardIssueEvent = Extract<DeliveredEvent, {
  type: 'issue.created' | 'issue.updated' | 'issue.commented' | 'issue.comment.edited' |
    'issue.attachment.added' | 'issue.attachment.deleted';
}>;
type ExtendedIssueEvent = Extract<DeliveredEvent, {
  type: 'issue.comment.deleted' | 'issue.deleted' | 'issue.moved' | 'worklog.recorded' | 'notification.event.emitted';
}>;
type IssueEvent = StandardIssueEvent | ExtendedIssueEvent;
type ReleaseEvent = Extract<DeliveredEvent, {type: 'releases.changed'}>;
type SprintEvent = Extract<DeliveredEvent, {type: 'sprint.started' | 'sprint.completed'}>;
type ApprovalEvent = Extract<DeliveredEvent, {type: 'workflow.approval.required'}>;

function isStandardIssueEvent(event: DeliveredEvent): event is StandardIssueEvent {
  return event.type === 'issue.created' || event.type === 'issue.updated' ||
    event.type === 'issue.commented' || event.type === 'issue.comment.edited' ||
    event.type === 'issue.attachment.added' || event.type === 'issue.attachment.deleted';
}

function isExtendedIssueEvent(event: DeliveredEvent): event is ExtendedIssueEvent {
  return event.type === 'issue.comment.deleted' || event.type === 'issue.deleted' || event.type === 'issue.moved' ||
    event.type === 'worklog.recorded' || event.type === 'notification.event.emitted';
}

async function teamRecipients(client: Connection, ids: string[], actorId: string) {
  if (!ids.length) return [];
  const {rows} = await client.query<{id: string}>(
    `SELECT DISTINCT person.id FROM team_members tm JOIN teams t ON t.id=tm.team_id
     JOIN users person ON person.id=tm.user_id
     WHERE t.id=ANY($1::uuid[]) AND t.archived_at IS NULL
       AND ${selectablePerson('person')} AND ${siteDirectoryFilter('person.id')}
       AND EXISTS (SELECT 1 FROM users author WHERE author.id=$2
         AND ${selectablePerson('author')} AND ${siteDirectoryFilter('author.id')})`,
    [ids,actorId],
  );
  return rows.map(({id}) => id);
}

export type NotificationDeliveryChange = NotificationChange & {
  worklogId?: string;
  worklogRemoved?: true;
  worklogRestriction?: string|null;
  commentAccess?: CommentEventAccess;
  commentNextAccess?: CommentEventAccess;
};

export function notificationCommentSql(
  commentId: string, issueId: string, person: string, access: string, nextAccess: string,
  keys = commentIssueKeys(person,issueId), removed = 'false', pointLookup = false,
) {
  return `(CASE WHEN ${commentId} IS NULL THEN true ELSE (
    ${commentEventAudienceSql(issueId,commentId,access,removed,keys,pointLookup)} AND ${commentEventSnapshotSql(nextAccess,keys)}
  ) END)`;
}

export function readableNotificationWorklog(
  id: string, removed: string, restriction: string, issue: string, project: string, user: string, subjects?: string,
) {
  const readable = (value: string) => subjects ? `(${value} IS NULL OR ${value}=ANY(${subjects}))` : readableWorklog(value,user,project);
  return `(${id} IS NULL OR CASE WHEN ${removed} THEN ${readable(restriction)} ELSE EXISTS (
    SELECT FROM worklog_entries w ${worklogEntryProjectJoin('w')}
    WHERE w.id=${id} AND w.issue_id=${issue} AND ${worklogEntryProject('w')}=${project}
      AND ${readable('w.restriction')}
  ) END)`;
}

function issueChanges(event: IssueEvent, rules: NotificationRules): NotificationDeliveryChange[] {
  if (event.type === 'issue.created') return [{kind: 'created'}];
  if (event.type === 'issue.commented') return [{kind: 'commented', commentId: event.payload.commentId}];
  if (event.type === 'issue.comment.edited') return [{kind:'commentEdited', commentId:event.payload.commentId}];
  if (event.type === 'issue.comment.deleted') return [{kind:'commentDeleted',commentId:event.payload.commentId}];
  if (event.type === 'issue.deleted') return [{kind:'deleted'}];
  if (event.type === 'issue.moved') return [{kind:'moved'}];
  if (event.type === 'notification.event.emitted') return [{kind:'customEvent', customEventId:event.payload.eventId}];
  if (event.type === 'worklog.recorded') {
    const {operation = 'created', worklogId, fields, restriction} = event.payload;
    const specialized = {created:'worklogCreated', updated:'worklogUpdated', deleted:'worklogDeleted'} as const;
    const kind = configuredIssueNotificationKind(rules, specialized[operation]);
    if (kind === 'updated' && !fields.length) return [];
    return [{kind, fields, worklogId, ...(operation === 'deleted' && {worklogRemoved:true, worklogRestriction:restriction ?? null})}];
  }
  if (event.type === 'issue.attachment.added' || event.type === 'issue.attachment.deleted')
    return [{kind: 'updated', fields: ['attachment']}];
  if (event.type !== 'issue.updated') return [];

  const {fields} = event.payload;
  const changes: NotificationChange[] = [];
  if (fields.includes('assigneeId')) changes.push({kind: 'assigned'});
  const {notificationTransition, movedFrom} = event.payload;
  if (movedFrom && configuredIssueNotificationKind(rules, 'moved') === 'moved') return [{kind:'moved'}];
  if (fields.includes('statusId')) changes.push({kind: configuredIssueNotificationKind(rules, notificationTransition ?? 'statusChanged')});
  const otherFields = [...new Set(fields)].filter((field) =>
    field !== 'assigneeId' && field !== 'statusId' && !silentIssueFields.has(field) &&
    !(fields.includes('statusId') && (field === 'resolvedAt' || field === 'resolution')),
  );
  if (otherFields.length) changes.push({kind: 'updated', fields: otherFields});
  return changes;
}

type Connection = Pick<PoolClient, 'query'>;
type Subjects =
  | {issueId: string; sprintId?: never; versionId?: never}
  | {sprintId: string; issueId?: never; versionId?: never}
  | {versionId: string; issueId?: never; sprintId?: never};
type Targets = Subjects & {
  projectId: string;
  actorId: string;
  changes: NotificationDeliveryChange[];
  recipients: Awaited<ReturnType<typeof notificationRecipients>>;
  visible: string[];
};

export function isNotificationEvent(event: DeliveredEvent): event is StandardIssueEvent | SprintEvent | ReleaseEvent | ApprovalEvent {
  if (event.type === 'releases.changed') {
    const {operation, requestedApproverIds} = event.payload;
    return operation === 'release' || operation === 'kanbanRelease' || (operation === 'approvers' && !!requestedApproverIds?.length);
  }
  return isStandardIssueEvent(event) || event.type === 'sprint.started' || event.type === 'sprint.completed' ||
    event.type === 'workflow.approval.required';
}

// The batch is one outbox event. Per-issue receipts let a retry resume its fanout.
export function notificationDeliveries(event: DeliveredEvent) {
  if (event.type === 'issue-ops.bulk.created') return [...bulkIssueCreations(event), ...bulkIssueApprovalRequests(event)];
  if (event.type === 'rest.bulk.created') return bulkIssueCreations(event);
  if (event.type === 'issue.updated' && event.payload.worklogRecorded) return [];
  if (event.type === 'issue.deleted' && event.payload.notify === false) return [];
  return isNotificationEvent(event) || isExtendedIssueEvent(event) ? [event] : [];
}

export async function bulkNotificationDeliveries(client: Connection, event: Extract<DeliveredEvent,{type:'bulk.completed'}>) {
  if (!event.payload.notify) return [];
  return (await bulkTaskEvents(client,event)).flatMap(({event: projected,writerXid}) =>
    notificationDeliveries(projected).map(notification => ({event:notification,writerXid})),
  );
}

export type RecipientPage = {after?: string; limit: number};

// Approvers are read by the participant key, one page at a time when the caller delivers in portions.
export async function approvalTargets(
  client: Connection, access: AccessService, event: ApprovalEvent,
  sourceId = event.id, writerXid?: string | null, page?: RecipientPage,
): Promise<Targets & {next?: string} | undefined> {
    const {issueId, projectId, actorId, approvalId} = event.payload;
    // The pending-vote test is kept out of index predicates: the per-user partial index would read
    // every round of a frequent approver instead of this round's key range.
    // Without statistics a bitmap scan and a sort of the round's remaining participants looks cheaper
    // than the key order, and every portion would reread the rest of the round.
    if (page) await client.query('SET LOCAL enable_sort=off');
    const {rows} = await client.query<{user_id: string; source_group_ids: string[]}>(`
      SELECT a.user_id,r.source_group_ids FROM workflow_approval_people a
      JOIN workflow_approval_rounds r ON r.id=a.round_id
      JOIN issues i ON i.id=r.issue_id AND i.project_id=r.project_id AND i.status_id=r.status_id
      WHERE a.round_id=$1 AND r.id=$1 AND r.issue_id=$2 AND r.project_id=$3 AND r.state='pending'
        AND (a.removed_at IS NULL AND a.decision IS NULL) IS TRUE AND i.deleted_at IS NULL AND i.archived_at IS NULL
        AND a.added_xid=coalesce($5::xid8,(SELECT writer_xid FROM outbox_events WHERE id=$4))
        ${page?.after ? 'AND a.user_id>$7' : ''} ORDER BY a.round_id,a.user_id LIMIT $6`,
    [approvalId, issueId, projectId, sourceId, writerXid ?? null, page?.limit ?? null, ...(page?.after ? [page.after] : [])]);
    if (page) await client.query('RESET enable_sort');
    trackPermissionPeople(client, {issueId, projectId}, rows.map(row => row.user_id));
    const changes: NotificationChange[] = [{kind: 'updated', fields: ['approvalRequested']}];
    const groups = rows[0]?.source_group_ids ?? [];
    const candidates = groups.length ? (await client.query<{user_id: string}>(`
      SELECT DISTINCT user_id FROM permission_effective_group_members
      WHERE group_id=ANY($1::uuid[]) AND user_id=ANY($2::uuid[])`,
    [groups, rows.map(row => row.user_id)])).rows : rows;
    const recipients = new Map(candidates.map(row => [row.user_id, new Set(['updated'] as const)]));
    const readers = recipients.size ? await access.readersOfIssues(
      [{issueId,projectId,includeArchived:false,userIds:[...recipients.keys()]}],client) : undefined;
    const visible = [...(readers?.get(issueId) ?? [])];
    const next = page && rows.length === page.limit ? rows.at(-1)!.user_id : undefined;
    return {issueId, projectId, actorId, changes, recipients, visible, next};
}

type NotificationEvent = IssueEvent | SprintEvent | ReleaseEvent | ApprovalEvent;
type IssueRoute = {
  event: IssueEvent; targets: Targets & {issueId: string}; archived: boolean; deleted: boolean;
  commentId?: string; commentRemoved: boolean; commentAccess?: CommentEventAccess; commentNextAccess?: CommentEventAccess;
};

function isIssueEvent(event: NotificationEvent): event is IssueEvent {
  return isStandardIssueEvent(event) || isExtendedIssueEvent(event);
}

async function customEventNames(client: Connection, events: readonly IssueEvent[]) {
  const ids = [...new Set(events.flatMap(event => event.type === 'notification.event.emitted' ? [event.payload.eventId] : []))];
  if (!ids.length) return new Map<string, string>();
  const {rows} = await client.query<{id: string; name: string}>(
    'SELECT id,name FROM notification_custom_events WHERE id=ANY($1::uuid[])', [ids]);
  return new Map(rows.map(({id, name}) => [id, name]));
}

async function issueTargets(client: Connection, access: AccessService, events: readonly IssueEvent[]) {
  const results = new Map<string, Targets>();
  if (!events.length) return results;
  const requests = events.map(event => {
    const {issueId, projectId, actorId} = event.payload;
    const deleted = event.type === 'issue.deleted';
    const archived = event.type === 'issue.updated' && event.payload.archived === true;
    const commentId = 'commentId' in event.payload ? event.payload.commentId : undefined;
    return {issueId, projectId, actorId, includeArchived: archived || deleted, deleted,
      commentId: event.type === 'issue.comment.deleted' ? undefined : commentId};
  });
  const sources = await issueNotificationStakeholdersBatch(client, requests);
  const customNames = await customEventNames(client, events);
  const directory: NotificationDirectory = new Map();
  const teams = new Map<string, string[]>();
  const routes: IssueRoute[] = [];
  const scopes = new Map<string, {issueId: string; projectId: string; includeArchived: boolean; ids: Set<string>}>();
  for (const [index, event] of events.entries()) {
    const {issueId, projectId, actorId} = event.payload;
    const source = sources.get(index);
    if (!actorId || !source) continue;
    const {deleted, includeArchived} = requests[index]!;
    const archived = includeArchived && !deleted;
    const commentId = 'commentId' in event.payload ? event.payload.commentId : undefined;
    const mentionIds = 'mentionIds' in event.payload ? event.payload.mentionIds ?? [] : [];
    const teamIds = 'mentionTeamIds' in event.payload ? event.payload.mentionTeamIds ?? [] : [];
    const changes = issueChanges(event, source.rules);
    if (!changes.length && !mentionIds.length && !teamIds.length) continue;
    if (event.type === 'notification.event.emitted') {
      const name = customNames.get(event.payload.eventId);
      if (!name) continue;
      changes[0]!.customEventName = name;
    }
    const mentioned = [...mentionIds];
    if (teamIds.length) {
      const key = JSON.stringify([actorId, [...teamIds].sort()]);
      let members = teams.get(key);
      if (!members) {
        members = await teamRecipients(client, teamIds, actorId);
        teams.set(key, members);
      }
      mentioned.push(...members);
    }
    if (mentioned.length) changes.push({kind:'mentioned', ...(commentId && {commentId})});
    if (!changes.length) continue;
    const recipients = await notificationRecipients(client, projectId, source, changes, mentioned, directory);
    if (!recipients.size) continue;
    routes.push({
      event, archived, deleted, commentId, commentRemoved: event.type === 'issue.comment.deleted',
      commentAccess: 'commentAccess' in event.payload ? event.payload.commentAccess : undefined,
      commentNextAccess: 'commentNextAccess' in event.payload ? event.payload.commentNextAccess : undefined,
      targets: {issueId, projectId, actorId, changes, recipients, visible: []},
    });
    // A deleted issue is read through its inactive scope, one issue at a time.
    if (deleted) continue;
    const scope = scopes.get(issueId) ?? {issueId, projectId, includeArchived: archived, ids: new Set<string>()};
    scope.includeArchived ||= archived;
    for (const id of recipients.keys()) scope.ids.add(id);
    scopes.set(issueId, scope);
  }

  const readable = await access.readersOfIssues([...scopes.values()].map(({ids, ...scope}) =>
    ({...scope, userIds: [...ids]})), client);
  for (const route of routes) {
    const {event, targets, deleted, archived, commentId, commentAccess, commentNextAccess} = route;
    const {issueId, projectId, recipients} = targets;
    const readers = readable.get(issueId);
    let visible = deleted
      ? await access.readersOfIssue({issueId, projectId, inactive: true}, [...recipients.keys()], client, archived)
      : [...recipients.keys()].filter(id => readers?.has(id));
    if (visible.length && event.type === 'worklog.recorded') {
      const {rows} = await client.query<{id:string}>(`SELECT candidate.id FROM unnest($6::uuid[]) candidate(id)
        WHERE ${readableNotificationWorklog('$1::uuid', '$2::boolean', '$3::text', '$4', '$5', 'candidate.id')}`,
        [event.payload.worklogId, event.payload.operation === 'deleted', event.payload.restriction ?? null, issueId, projectId, visible]);
      visible = rows.map(({id}) => id);
    }
    if (commentId && visible.length) visible = (await client.query<{id:string}>(
      `WITH readers AS MATERIALIZED (SELECT id,${commentSubjectKeys('id','$6')} AS keys FROM unnest($1::uuid[]) reader(id))
       SELECT id FROM readers WHERE ${notificationCommentSql('$2::uuid','$3::uuid','id','$4::jsonb','$5::jsonb','readers.keys','$7::boolean')}`,
      [visible,commentId,issueId,commentAccess ?? null,commentNextAccess ?? null,projectId,route.commentRemoved],
    )).rows.map(({id}) => id);
    const changes = commentAccess || commentNextAccess ? targets.changes.map(change => ({
      ...change,...(change.commentId && commentAccess && {commentAccess}),
      ...(change.commentId && commentNextAccess && {commentNextAccess}),
    })) : targets.changes;
    results.set(event.id, {...targets, changes, visible});
  }
  return results;
}

export async function notificationTargetsBatch(client: Connection, access: AccessService, events: readonly NotificationEvent[]) {
  const targets = await issueTargets(client, access, events.filter(isIssueEvent));
  for (const event of events) {
    if (isIssueEvent(event)) continue;
    const result = await notificationTargets(client, access, event);
    if (result) targets.set(event.id, result);
  }
  return targets;
}

export async function notificationTargets(
  client: Connection, access: AccessService, event: NotificationEvent,
  sourceId = event.id, writerXid?: string | null, page?: RecipientPage,
): Promise<Targets & {next?: string} | undefined> {
  if (event.type === 'workflow.approval.required') return approvalTargets(client, access, event, sourceId, writerXid, page);
  if (isIssueEvent(event)) return (await issueTargets(client, access, [event])).get(event.id);
  if (event.type === 'releases.changed') return releaseTargets(client, access, event);
  const {actorId, boardId, projectId, sprintId} = event.payload;
  const kind = event.type === 'sprint.started' ? 'sprintStarted' : 'sprintCompleted';
  const changes: NotificationChange[] = [{kind}];
  const {rows: [source]} = await client.query<{rules: NotificationRules; boardMembers: string[]; projectLeadId: string}>(
    `SELECT scheme.rules || p.notification_rules AS rules,p.lead_id AS "projectLeadId",
      ARRAY(${projectRoleHoldersSql('p.id')}) AS "boardMembers"
    FROM board_sprints sprint JOIN boards b ON b.id=sprint.board_id
    JOIN projects p ON p.id=b.project_id JOIN notification_schemes scheme ON scheme.id=p.notification_scheme_id
    WHERE sprint.id=$1 AND b.id=$2 AND p.id=$3 AND sprint.deleted_at IS NULL`, [sprintId, boardId, projectId],
  );
  if (!source) return;
  const recipients = await notificationRecipients(client, projectId, {...source, actorId}, changes, []);
  const {rows: people} = await client.query<{id: string; sysadmin: boolean}>(
    `SELECT id,sysadmin FROM users WHERE id=ANY($1::uuid[]) AND ${selectablePerson('users')}`, [[...recipients.keys()]],
  );
  const visible: string[] = [];
  for (const person of people)
    if (await canReadBoardEvent(access, {...person, sessionId: ''}, {projectId, boardId}, client))
      visible.push(person.id);
  return {sprintId, projectId, actorId, changes, recipients, visible};
}


async function releaseTargets(client: Connection, access: AccessService, event: ReleaseEvent): Promise<Targets | undefined> {
  const {actorId, projectId, versionId, operation, requestedApproverIds} = event.payload;
  const requesting = operation === 'approvers';
  const changes: NotificationChange[] = [{kind: requesting ? 'versionApprovalRequested' : 'versionReleased'}];
  const {rows: [source]} = await client.query<{rules: NotificationRules; releaseApprovers: string[]; projectLeadId: string}>(
    `SELECT scheme.rules || p.notification_rules AS rules,p.lead_id AS "projectLeadId",ARRAY(
       SELECT a.user_id FROM release_approvers a WHERE a.version_id=v.id
       AND (NOT $3::boolean OR (a.state='waiting' AND a.user_id=ANY($4::uuid[])))
     ) AS "releaseApprovers"
     FROM release_versions v JOIN projects p ON p.id=v.project_id JOIN notification_schemes scheme ON scheme.id=p.notification_scheme_id
     WHERE v.id=$1 AND p.id=$2 AND NOT v.archived AND v.released<>$3`,
    [versionId, projectId, requesting, requestedApproverIds ?? []],
  );
  if (!source || (requesting && !source.releaseApprovers.length)) return;
  const recipients = await notificationRecipients(client, projectId, {...source, actorId}, changes, []);
  const {rows: people} = await client.query<{id: string; sysadmin: boolean}>(
    `SELECT id,sysadmin FROM users WHERE id=ANY($1::uuid[]) AND ${selectablePerson('users')} AND NOT service_account`,
    [[...recipients.keys()]],
  );
  const visible: string[] = [];
  for (const person of people)
    if (await access.can({...person, sessionId: ''}, 'project.view', {projectId}, client, 'read')) visible.push(person.id);
  return {versionId, projectId, actorId, changes, recipients, visible};
}
