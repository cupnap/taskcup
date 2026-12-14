import type { Actor } from '@taskcup/shared';
import { AccessService, ApiError, type Transaction } from '../../core';
import { recordIssueChangesFrom, visibleIssues, type IssueConnection } from '../issues';
import type { KanbanVersionMove } from './transfer';

// A completed card stays eligible until every active fix version is released.
// Probe the membership index per candidate instead of hashing all memberships.
export const kanbanPendingIssue = `(NOT EXISTS (
  SELECT 1 FROM release_issue_versions m WHERE m.issue_id=i.id AND m.field='fixVersions' OFFSET 0
) OR EXISTS (
  SELECT 1 FROM release_issue_versions m JOIN release_versions v ON v.id=m.version_id
  WHERE m.issue_id=i.id AND m.field='fixVersions' AND NOT (v.released OR v.archived) OFFSET 0
))`;

type KanbanScope = Pick<KanbanVersionMove, 'projectId' | 'statusIds' | 'lastNumber'>;
type Selection = {sql: string; values: readonly unknown[]};
type BoardMembership = (bind: (value: unknown) => string) => string;

function kanbanEligibleIssues(
  access: AccessService, actor: Actor, scope: KanbanScope, ids?: readonly string[], boardMembers?: BoardMembership,
): Selection {
  const readable = visibleIssues(access, actor);
  const values: unknown[] = [...readable.values];
  const project = '$' + values.push(scope.projectId);
  const statuses = '$' + values.push(scope.statusIds);
  const upper = '$' + values.push(scope.lastNumber);
  const issueRows = boardMembers ? '(' + boardMembers(value => '$' + values.push(value)) + ')' : 'readable';
  const candidates = ids ? 'AND i.id=ANY($' + values.push(ids) + '::uuid[])' : '';
  return {
    sql: `WITH readable AS NOT MATERIALIZED (${readable.sql})
      SELECT i.id,i.project_id FROM ${issueRows} i JOIN issue_types t ON t.id=i.type_id AND NOT t.epic
      WHERE i.project_id=${project} AND i.status_id=ANY(${statuses}::uuid[]) AND i.number<=${upper}
        ${candidates} AND (NOT t.subtask OR EXISTS (SELECT 1 FROM readable p WHERE p.id=i.parent_id OFFSET 0))
        AND ${kanbanPendingIssue}`,
    values,
  };
}

export async function hasKanbanReleaseIssues(
  client: IssueConnection, access: AccessService, actor: Actor, scope: KanbanScope, boardMembers?: BoardMembership,
) {
  if (!scope.statusIds.length || !scope.lastNumber) return false;
  const {sql, values} = kanbanEligibleIssues(access, actor, scope, undefined, boardMembers);
  return !!(await client.query(sql + ' LIMIT 1', [...values])).rowCount;
}

export async function requireKanbanReleaser(
  tx: Transaction, access: AccessService, actorId: string, projectId: string, token?: Actor['token'],
): Promise<Actor> {
  const {client} = tx;
  await access.lockPermissionChanges(client, 'shared');
  const {rows: [user]} = await client.query<{sysadmin: boolean; guest: boolean}>(
    `SELECT sysadmin,EXISTS(SELECT 1 FROM policy_guests g WHERE g.user_id=u.id) AS guest
     FROM users u WHERE id=$1 AND active AND directory_product_allowed(u)`, [actorId],
  );
  if (!user) throw new ApiError(403, 'FORBIDDEN', 'Kanban release actor is unavailable');
  const actor: Actor = {id: actorId, ...user, sessionId: ''};
  if (token) {
    const credentials = token.oauthClientId
      ? `SELECT scopes,oauth_visible_projects(client_id) AS projects FROM oauth_live_access
           WHERE id=$1 AND user_id=$2 AND client_id=$3`
      : `SELECT CASE WHEN p.id IS NULL THEN t.scopes ELSE ARRAY(
          SELECT unnest(t.scopes) INTERSECT SELECT jsonb_array_elements_text(p.manifest->'scopes')
        ) || ARRAY['read'] END AS scopes,policy_app_projects(p) AS projects
        FROM api_tokens t JOIN users owner ON owner.id=t.owner_id AND owner.active
        LEFT JOIN plugin_installations p ON p.id=$3
        WHERE t.id=$1 AND t.revoked_at IS NULL AND t.expires_at>now()
          AND (CASE WHEN $3::uuid IS NULL THEN t.owner_id=$2 AND (owner.service_account OR sso_personal_tokens_allowed(t.owner_id))
            ELSE p.enabled AND p.account_id=t.owner_id AND plugin_credential_matches(p,t.id) END)`;
    const {rows: [live]} = await client.query<{scopes: string[]; projects: string[] | null}>(
      credentials, [token.id, actorId, token.oauthClientId ?? token.pluginInstallationId ?? null],
    );
    if (!live) throw new ApiError(403, 'FORBIDDEN', 'Kanban release credential is unavailable');
    const projects = token.pluginProjectIds;
    actor.token = {...token, scopes: token.scopes.filter(scope => live.scopes.includes(scope)),
      pluginProjectIds: live.projects && projects ? live.projects.filter(project => projects.includes(project)) : live.projects ?? projects};
  }
  await access.requireProject(actor, 'board.view', projectId, client);
  await access.requireProject(actor, 'releases.manage', projectId, client, undefined, 'write');
  return actor;
}

// Kanban release assigns the new version as part of publishing the completed cards.
export async function moveKanbanVersionBatch(
  tx: Transaction, access: AccessService, actor: Actor, move: KanbanVersionMove,
  cursor: string | null, size: number, prepare?: (ids: string[]) => Promise<BoardMembership>,
) {
  const {rows} = await tx.client.query<{id: string}>(
    `SELECT id FROM issues WHERE project_id=$1 AND number<=$2 AND status_id=ANY($3::uuid[])
       AND deleted_at IS NULL ${cursor ? 'AND id>$5' : ''}
       ORDER BY id LIMIT $4 FOR NO KEY UPDATE`,
    cursor
      ? [move.projectId, move.lastNumber, move.statusIds, size, cursor]
      : [move.projectId, move.lastNumber, move.statusIds, size],
  );
  const ids = rows.map(({id}) => id);
  if (ids.length) {
    const members = await prepare?.(ids);
    await mutateMemberships(tx, actor.id, kanbanEligibleIssues(access, actor, move, ids, members), move.sourceId, 'release');
  }
  return ids;
}

export function mutateBoardVersionMembers(
  tx: Transaction, actorId: string, issueIds: readonly string[], versionId: string | null, mode: 'append' | 'clear',
) {
  return mutateMemberships(tx, actorId, {
    sql: 'SELECT id,project_id FROM issues WHERE id=ANY($1::uuid[])',
    values: [issueIds],
  }, versionId, mode);
}

// All callers lock the candidate issue rows before checking eligibility and changing membership.
async function mutateMemberships(
  tx: Transaction, actorId: string, selection: Selection, versionId: string | null, mode: 'append' | 'clear' | 'release',
) {
  const version = '$' + (selection.values.length + 1);
  const keep = {append: 'true', clear: 'c.archived', release: 'c.archived OR c.released'}[mode];
  const {rowCount} = await recordIssueChangesFrom(tx, actorId, {
    cte: `eligible AS MATERIALIZED (${selection.sql}),
      current AS MATERIALIZED (
        SELECT m.issue_id,v.id,v.name,v.archived,v.released
        FROM eligible e JOIN release_issue_versions m ON m.issue_id=e.id AND m.field='fixVersions'
        JOIN release_versions v ON v.id=m.version_id
      ), removed AS (
        DELETE FROM release_issue_versions m USING current c
        WHERE m.issue_id=c.issue_id AND m.field='fixVersions' AND m.version_id=c.id
          AND c.id IS DISTINCT FROM ${version}::uuid AND NOT (${keep})
        RETURNING m.issue_id,m.version_id
      ), assigned AS (
        INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
        SELECT e.project_id,e.id,'fixVersions',${version} FROM eligible e
        WHERE ${version}::uuid IS NOT NULL ON CONFLICT DO NOTHING
        RETURNING issue_id,version_id
      ), changed AS MATERIALIZED (
        SELECT issue_id FROM removed UNION SELECT issue_id FROM assigned
      ), touched AS (
        UPDATE issues i SET updated_at=statement_timestamp() FROM changed c WHERE i.id=c.issue_id
      ), next AS (
        SELECT c.issue_id,c.id,c.name FROM current c
        WHERE NOT EXISTS (SELECT 1 FROM removed r WHERE r.issue_id=c.issue_id AND r.version_id=c.id)
        UNION ALL
        SELECT a.issue_id,v.id,v.name FROM assigned a JOIN release_versions v ON v.id=a.version_id
      ), old_values AS (
        SELECT issue_id,jsonb_agg(jsonb_build_object('id',id,'name',name) ORDER BY id) AS snapshot
        FROM current GROUP BY issue_id
      ), new_values AS (
        SELECT issue_id,jsonb_agg(jsonb_build_object('id',id,'name',name) ORDER BY id) AS snapshot
        FROM next GROUP BY issue_id
      )`,
    sql: `SELECT c.issue_id,'fixVersions' AS field,
        to_jsonb(coalesce(b.snapshot,'[]'::jsonb)::text) AS before,
        to_jsonb(coalesce(a.snapshot,'[]'::jsonb)::text) AS after
      FROM changed c LEFT JOIN old_values b USING(issue_id) LEFT JOIN new_values a USING(issue_id)`,
    values: [...selection.values, versionId],
  });
  return !!rowCount;
}
