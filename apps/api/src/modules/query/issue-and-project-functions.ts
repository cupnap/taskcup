import {commentAudienceCte,commentAudienceSql,commentIssueKeys,commentProjectKeys} from '../../core/comment-audience';
import {actions, actionRules, idSchema, issueKeySchema, type Action} from '@taskcup/shared';
import {backfillReady, projectRoleHoldersSql} from '../../core';
import {registeredPerson} from '../../core/selectable-people';
import {queryCreatorSql} from './creator';
import {commentActivityBackfill} from './history-backfill';
import type {Field, QuerySetFunction} from './fields';
import type {Token} from './parser';

const projectActions = new Map<string,Action>(actions.filter(action => actionRules[action].scope === 'project')
  .map(action => [action.toLowerCase(), action]));
for (const [jira, taskcup] of [
  ['browse projects', 'issue.view'], ['browse spaces', 'issue.view'],
  ['administer projects', 'project.update'], ['administer spaces', 'project.update'],
  ['create issues', 'issue.create'], ['edit issues', 'issue.edit'], ['delete issues', 'issue.delete'],
  ['assign issues', 'issue.assign'], ['assignable user', 'issue.assignable'],
  ['transition issues', 'issue.transition'], ['resolve issues', 'issue.transition'], ['close issues', 'issue.transition'],
  ['add comments', 'issue.comment'], ['create attachments', 'issue.attach'], ['link issues', 'link.manage'],
  ['set issue security', 'permissions.security'],
] satisfies [string, Action][]) {
  projectActions.set(jira, taskcup);
  projectActions.set(jira.replaceAll(' ', '_'), taskcup);
  projectActions.set(jira.replace('issues', 'work items'), taskcup);
}

function person(text: string, bind: (value: unknown) => string) {
  const user = bind(text);
  return `SELECT u.id FROM users u WHERE ${registeredPerson('u')} AND
    (u.name=${user} OR u.id::text=lower(${user}))`;
}
const leadProjects: QuerySetFunction = (operand, {bind, currentUserId, invalid, allowedProjects, projectId}) => {
  if (operand.args.length > 1) invalid('functionAtMostOneUser', operand);
  const subject = operand.args[0]
    ? ' IN (' + person(operand.args[0].text, bind) + ')'
    : '=' + bind(currentUserId) + '::uuid';
  return `${projectId} IN (SELECT p.id FROM projects p JOIN (${allowedProjects('issue.view')}) allowed USING(id)
    WHERE p.lead_id${subject})`;
};
const permittedProjects: QuerySetFunction = (operand, {allowedProjects, invalid, projectId}) => {
  const action = projectActions.get(operand.args[0]?.text.toLowerCase().trim() ?? '');
  if (operand.args.length !== 1 || !action) return invalid('unknownFunction', operand);
  return projectId + ' IN (SELECT scope.id FROM (' + allowedProjects(action) + ') scope)';
};
const projectsWithRole: QuerySetFunction = (operand, {allowedProjects, bind, invalid, actorId, projectId}) => {
  if (operand.args.length !== 1 || !operand.args[0]!.text.trim()) invalid('unknownFunction', operand);
  const role = bind(operand.args[0]!.text.toLowerCase());
  const actor = bind(actorId) + '::uuid';
  return `${projectId} IN (SELECT scope.id FROM (${allowedProjects('issue.view')}) scope
    CROSS JOIN permission_roles role
    WHERE (lower(role.id)=${role} OR lower(role.name)=${role}) AND
      ${actor} IN (${projectRoleHoldersSql('scope.id', 'role.id')}))`;
};

const setOperators = ['IN', 'NOT IN'] as const;
type Set = NonNullable<Field['setFunctions']>;
const completion = (sets: Set): NonNullable<Field['completionFunctions']> => [...sets.values()].flatMap(entry =>
  typeof entry !== 'function' && entry.suggestion ? [{template: entry.suggestion, operators: setOperators}] : []);
type SetOptions = {relatedIssues?: boolean; compactRows?: boolean; indexedLookups?: boolean};
function set(entries: readonly (readonly [string, QuerySetFunction, SetOptions?])[]) {
  const functions: Set = new Map(entries.map(([suggestion, withArguments, options]) => [
    suggestion.slice(0, suggestion.indexOf('(')).toLowerCase(),
    {suggestion, withArguments, ...options},
  ]));
  return {setFunctions: functions, completionFunctions: completion(functions)};
}

export const projectFunctions = set([
  ['projectsLeadByUser()', leadProjects], ['spacesLeadByUser()', leadProjects],
  ['projectsWhereUserHasPermission("")', permittedProjects], ['spacesWhereUserHasPermission("")', permittedProjects],
  ['projectsWhereUserHasRole("")', projectsWithRole], ['spacesWhereUserHasRole("")', projectsWithRole],
]);

function typeFunction(subtask: boolean): QuerySetFunction {
  return (operand, {invalid}) => {
    if (operand.args.length) invalid('setFunction', operand);
    return 'i.type_id IN (SELECT id FROM issue_types WHERE subtask=' + subtask + ')';
  };
}
export const typeFunctions = set([
  ['standardIssueTypes()', typeFunction(false)], ['standardWorkTypes()', typeFunction(false)],
  ['subTaskIssueTypes()', typeFunction(true)], ['subtaskWorkTypes()', typeFunction(true)],
]);

export function inactiveUsers(column: string | (() => string)) {
  return set([['inactiveUsers()', (operand, {invalid}) => {
    if (operand.args.length) invalid('setFunction', operand);
    const id = typeof column === 'function' ? column() : column;
    return `CASE WHEN ${id} IS NOT NULL THEN ${id} IN (SELECT u.id FROM users u
      WHERE NOT u.active AND ${registeredPerson('u')}) END`;
  }]]);
}

const linkLabels = new Map([
  ['is blocked by', 'blockedby'], ['is duplicated by', 'duplicatedby'],
  ['is cloned by', 'clonedby'], ['relates to', 'relates'],
]);
export const linkedIssues: QuerySetFunction = (operand, {bind, invalid, seedCandidates}) => {
  const [source, type] = operand.args;
  if (!source || operand.args.length > 2) return invalid('unknownFunction', operand);
  const key = issueKeySchema.safeParse(source.text);
  const id = idSchema.safeParse(source.text);
  if (!key.success && !id.success) return invalid('unknownFunction', {token: source});
  const anchorId = id.success ? bind(id.data) + '::uuid'
    : '(SELECT id FROM issues WHERE project_id=(SELECT project_id FROM project_keys WHERE key=' +
      bind(key.data!.slice(0, key.data!.lastIndexOf('-'))) + ') AND number=' +
      bind(Number(key.data!.slice(key.data!.lastIndexOf('-') + 1))) + '::integer LIMIT 1)';
  const label = type?.text.toLowerCase();
  const labels = label === undefined ? undefined : bind([label, linkLabels.get(label) ?? label]) + '::text[]';
  const direction = (side: 'outward' | 'inward') => labels ? ` AND EXISTS (SELECT FROM issue_link_types t
      WHERE t.outward_key=l.kind AND (lower(t.name)=ANY(${labels}) OR t.id::text=ANY(${labels})
        OR lower(t.${side})=ANY(${labels}) OR lower(t.${side}_key)=ANY(${labels})))` : '';
  // Both key resolution and visibility are point reads. A hidden or missing
  // anchor yields no link candidates in either direction.
  const links = `WITH anchor AS MATERIALIZED (SELECT id FROM related_visible WHERE id=${anchorId} LIMIT 1)
    SELECT l.target_id AS issue_id FROM issue_links l WHERE l.source_id=(SELECT id FROM anchor)${direction('outward')}
    UNION ALL SELECT l.source_id FROM issue_links l WHERE l.target_id=(SELECT id FROM anchor)${direction('inward')}`;
  if (seedCandidates) {
    seedCandidates('SELECT DISTINCT issue_id FROM (' + links + ') linked', {batchIds: true});
    return 'TRUE';
  }
  return 'i.id IN (' + links + ')';
};

const relativeUpdate = (token: Token) => {
  const smallUnit = /^([+-]?)(\d{1,5})[hm]$/.exec(token.text);
  if (!smallUnit) return token;
  const divisor = token.text.endsWith('h') ? 24 : 1440;
  return {...token, text: (smallUnit[1] ?? '') + Math.ceil(Number(smallUnit[2]) / divisor) + 'd'};
};
const updatedBy: QuerySetFunction = (operand, {actorId,bind,date,invalid,lookup}) => {
  const [user, from, to] = operand.args;
  if (!user || operand.args.length > 3) return invalid('unknownFunction', operand);
  const lower = from && date({token: relativeUpdate(from)});
  const upper = to && date({token: relativeUpdate(to)});
  const period = (column: string) => (lower ? ` AND ${column}>=${lower}` : '') + (upper
    ? (/^\d{4}[-/]\d\d[-/]\d\d$/.test(to!.text) ? ` AND ${column}<${upper}+interval '1 day'` : ` AND ${column}<=${upper}`) : '');
  const contributors = lookup(person(user.text, bind));
  const viewer = bind(actorId);
  const audience=commentAudienceCte(viewer,`SELECT DISTINCT i.project_id
    FROM activity a JOIN issues i ON i.id=a.issue_id
    WHERE EXISTS (SELECT FROM issue_comments c WHERE c.id=a.comment_id AND c.visibility_kind<>'public')
      OR EXISTS (SELECT FROM comment_activity_audiences s WHERE s.comment_id=a.comment_id AND s.kind=a.kind)`);
  const keys=commentProjectKeys('i.project_id');
  const legacyComments = backfillReady(commentActivityBackfill) ? '' : `
    UNION ALL SELECT c.issue_id FROM issue_comments c JOIN ${contributors} u ON c.author_id=u.id
    WHERE NOT EXISTS (SELECT FROM query_comment_activity a WHERE a.comment_id=c.id AND a.kind='created')
      AND ${commentAudienceSql('c',commentIssueKeys(viewer,'c.issue_id'))}${period('c.created_at')}`;
  // Comment revisions are counted through their latest activity rather than every revision.
  return `((${queryCreatorSql()} IN (SELECT id FROM ${contributors})${period('i.created_at')}) OR i.id IN (
    WITH activity AS MATERIALIZED (
      SELECT a.* FROM query_comment_activity a JOIN ${contributors} u ON a.actor_id=u.id
      WHERE TRUE${period('a.created_at')}
    ), ${audience}
    SELECT h.issue_id FROM issue_history h JOIN ${contributors} u ON h.actor_id=u.id
      WHERE h.field NOT LIKE 'commentBody.%' AND h.field NOT LIKE 'commentVisibility.%' AND h.field NOT LIKE 'commentPin.%'${period('h.created_at')}
    UNION ALL SELECT a.issue_id FROM activity a JOIN issues i ON i.id=a.issue_id
    WHERE NOT EXISTS (SELECT FROM issue_comments c WHERE c.id=a.comment_id AND ${commentAudienceSql('c',keys)} IS NOT TRUE)
      AND NOT EXISTS (SELECT FROM comment_activity_audiences s WHERE s.comment_id=a.comment_id AND s.kind=a.kind
        AND (${commentAudienceSql('s',keys)} AND ${commentAudienceSql('s',keys,'next_')}) IS NOT TRUE)${legacyComments}))`;
};
const activitySet = (table: 'issue_votes' | 'issue_watchers'): QuerySetFunction => (operand, {bind, currentUserId, invalid, seedCandidates}) => {
  if (operand.args.length) invalid('setFunction', operand);
  const matches = 'SELECT issue_id FROM ' + table + ' WHERE user_id=' + bind(currentUserId) + '::uuid';
  if (seedCandidates) {
    seedCandidates(matches);
    return 'TRUE';
  }
  return 'i.id IN (' + matches + ')';
};
const issueHistory: QuerySetFunction = (operand, {bind, actorId, invalid, lookup, seedCandidates}) => {
  if (operand.args.length) invalid('setFunction', operand);
  const viewer = bind(actorId) + '::uuid';
  const recent = lookup(`SELECT v.issue_id AS id FROM query_issue_views v
    JOIN LATERAL (SELECT id FROM related_visible WHERE id=v.issue_id LIMIT 1) issue ON true
    WHERE v.user_id=${viewer} ORDER BY v.viewed_at DESC,v.issue_id LIMIT 50`);
  seedCandidates?.('SELECT id AS issue_id FROM ' + recent, {indexed: true});
  return 'i.id IN (SELECT id FROM ' + recent + ')';
};
const historyOptions = {relatedIssues: true, compactRows: true, indexedLookups: true};
export const issueKeyFunctions = set([
  ['linkedIssues("")', linkedIssues, {relatedIssues: true}], ['linkedWorkItems("")', linkedIssues, {relatedIssues: true}],
  ['updatedBy("")', updatedBy],
  ['votedIssues()', activitySet('issue_votes')], ['votedWorkItems()', activitySet('issue_votes')],
  ['watchedIssues()', activitySet('issue_watchers')], ['watchedWorkItems()', activitySet('issue_watchers')],
  ['issueHistory()', issueHistory, historyOptions], ['workItemHistory()', issueHistory, historyOptions],
]);
