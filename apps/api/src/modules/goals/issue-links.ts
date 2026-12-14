import {goalLinkIdsSchema, goalLinkPatchSchema, type Actor, type GoalOption} from '@taskcup/shared';
import {ApiError, resourceNotFound, type AccessService} from '../../core';
import {requireLiveMutationToken} from '../../core/token-admission';
import {registerIssueExtension, type IssueChange, type IssueConnection} from '../issues';

type Link = GoalOption & {issueId: string; projectId: string};

export function readableGoalProjects(access: AccessService, actor: Actor, candidates?: string) {
  const allowed = access.accessibleProjects(actor, 'goals.view', 'read', ['project.view'], candidates);
  return {sql: `SELECT id FROM (${allowed.sql}) p WHERE 'project.view'=ANY(p.actions)`, values: allowed.values};
}

async function readableLinks(client: IssueConnection, actor: Actor, access: AccessService, issueIds: readonly string[]) {
  if (!issueIds.length) return [];
  const allowed = readableGoalProjects(access, actor, 'SELECT DISTINCT project_id FROM linked');
  const {rows} = await client.query<Link>(
    `WITH linked AS MATERIALIZED (
       SELECT l.issue_id,g.id,g.name,g.project_id
       FROM goal_issue_links l JOIN project_goals g ON g.id=l.goal_id
       WHERE l.issue_id=ANY($${allowed.values.length + 1}::uuid[])
     ), allowed AS MATERIALIZED (SELECT id FROM (${allowed.sql}) p)
     SELECT l.issue_id AS "issueId",l.id,l.name,l.project_id AS "projectId"
     FROM linked l JOIN allowed ON allowed.id=l.project_id ORDER BY l.name,l.id`,
    [...allowed.values, issueIds],
  );
  return rows;
}

async function validateGoals(client: Parameters<typeof requireLiveMutationToken>[0], actor: Actor, access: AccessService,
  issueProject: string, ids: readonly string[]) {
  await requireLiveMutationToken(client, actor, issueProject);
  if (!ids.length) return [];
  const allowed = readableGoalProjects(access, actor, 'SELECT DISTINCT project_id FROM requested');
  const {rows} = await client.query<{id: string; name: string; projectId: string; archived: boolean}>(
    `WITH requested AS MATERIALIZED (
       SELECT DISTINCT project_id FROM project_goals WHERE id=ANY($${allowed.values.length + 1}::uuid[])
     ), allowed AS MATERIALIZED (SELECT id FROM (${allowed.sql}) p)
     SELECT g.id,g.name,g.project_id AS "projectId",g.archived_at IS NOT NULL AS archived
     FROM project_goals g JOIN allowed ON allowed.id=g.project_id
     WHERE g.id=ANY($${allowed.values.length + 1}::uuid[]) ORDER BY g.id FOR SHARE OF g`,
    [...allowed.values, ids],
  );
  if (rows.length !== ids.length) throw resourceNotFound();
  if (rows.some(row => row.archived)) throw new ApiError(409, 'GOAL_ARCHIVED', 'Choose active goals for new links');
  if (actor.token?.oauthClientId || actor.token?.pluginInstallationId)
    for (const project of new Set(rows.map(row => row.projectId).filter(id => id !== issueProject)))
      await requireLiveMutationToken(client, actor, project);
  return rows;
}

async function addGoals(client: IssueConnection, issueId: string, ids: readonly string[]) {
  if (ids.length) await client.query(
    'INSERT INTO goal_issue_links(issue_id,goal_id) SELECT $1,id FROM unnest($2::uuid[]) AS goal(id) ON CONFLICT DO NOTHING',
    [issueId, ids],
  );
}

registerIssueExtension({
  key: 'goals',
  readAction: 'goals.view',
  readExpression: {presentWhen:'EXISTS (SELECT FROM goal_issue_links l WHERE l.issue_id=i.id)'},
  create: {
    schema: goalLinkIdsSchema.optional(),
    async save({client}, issue, ids, actor, access) {
      if (!ids?.length) return;
      await access.requireProject(actor, 'goals.view', issue.projectId, client, undefined, 'read');
      await validateGoals(client, actor, access, issue.projectId, ids);
      await addGoals(client, issue.id, ids);
    },
  },
  update: {
    schema: goalLinkPatchSchema,
    async save({client}, issue, {ids, expected}, actor, _context, access) {
      await access.requireProject(actor, 'goals.view', issue.projectId, client, undefined, 'read');
      const links = await readableLinks(client, actor, access, [issue.id]);
      const before = new Set(links.map(link => link.id));
      if (before.size !== expected.length || expected.some(id => !before.has(id)))
        throw new ApiError(409, 'GOALS_STALE', 'Goal links changed while you were editing them');
      const next = new Set(ids);
      const removed = links.filter(link => !next.has(link.id));
      const added = await validateGoals(client, actor, access, issue.projectId, ids.filter(id => !before.has(id)));
      if (!removed.length && !added.length) return;
      if (removed.length) await client.query(
        'DELETE FROM goal_issue_links WHERE issue_id=$1 AND goal_id=ANY($2::uuid[])', [issue.id, removed.map(link => link.id)],
      );
      await addGoals(client, issue.id, added.map(link => link.id));
      // Each history entry is visible only to readers of both the issue and the linked goal's project.
      const changes: IssueChange[] = [];
      for (const projectId of new Set([...removed, ...added].map(link => link.projectId))) {
        changes.push({
          field: 'goals', referenceProjectId: projectId,
          before: removed.filter(link => link.projectId === projectId).map(link => link.name),
          after: added.filter(link => link.projectId === projectId).map(link => link.name),
        });
      }
      return changes;
    },
  },
  history: {
    labelKey: 'goals.field',
    referenceSource: true,
    format: values => values.map(value => Array.isArray(value) ? value.join(', ') || null : null),
  },
  async present(issues, actor, client, access) {
    const result = new Map<string, GoalOption[]>();
    const rows = await readableLinks(client, actor, access, issues.map(issue => issue.id));
    for (const {issueId, ...goal} of rows) {
      const links = result.get(issueId);
      if (links) links.push(goal);
      else result.set(issueId, [goal]);
    }
    return result;
  },
});
