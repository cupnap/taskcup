import {selectablePerson} from '../../core/selectable-people';
import type {Transaction} from '../../core';
import {siteFeatureDisabled, siteFeatureEnabled} from '../../core/site-settings';
import type {CommentAudience} from './comment-access';
import type {IssueConnection} from './reader';

export type IssueChange = {field: string; before: unknown; after: unknown; referenceProjectId?: string};

// The source is trusted SQL selecting issue_id, field and JSONB before/after.
export async function recordIssueChangesFrom(tx: Transaction, actorId: string | null, source: {
  cte?: string; sql: string; values: readonly unknown[]; worklogRestriction?: string | null; archiveJobId?: string; returnIssueIds?: boolean; commentNextAudience?:CommentAudience;
  referenceProjects?: boolean;
}) {
  const values = [...source.values];
  const actor = '$' + values.push(actorId);
  const optionalColumns = [
    ...(source.worklogRestriction ? [['worklog_restriction',source.worklogRestriction]] : []),
    ...(source.archiveJobId ? [['archive_job_id',source.archiveJobId]] : []),
    ...(source.commentNextAudience ? [
      ['next_visibility_kind',source.commentNextAudience.visibilityKind],
      ['next_visibility_target',source.commentNextAudience.visibilityTarget],
      ['next_visibility_project_id',source.commentNextAudience.visibilityProjectId],
    ] : []),
  ];
  const columns = optionalColumns.map(([column]) => ',' + column).join('') +
    (source.referenceProjects ? ',reference_project_id' : '');
  const bindings = optionalColumns.map(([, value]) => ',$' + values.push(value)).join('') +
    (source.referenceProjects ? ',h.reference_project_id' : '');
  return tx.client.query<{issue_id:string}>(
    `${source.cte ? 'WITH ' + source.cte : ''}
     INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value${columns})
     SELECT h.issue_id,${actor},h.field,coalesce(h.before,'null'::jsonb),coalesce(h.after,'null'::jsonb)${bindings}
     FROM (${source.sql}) h${source.returnIssueIds ? ' RETURNING issue_id' : ''}`,
    values,
  );
}

export async function recordIssueChanges(
  tx: Transaction,
  issue: {id: string; projectId: string},
  actorId: string | null,
  changes: readonly IssueChange[],
  worklogRestriction?: string | null,
  commentNextAudience?: CommentAudience,
) {
  if (!changes.length) return;
  await recordIssueChangesFrom(tx, actorId, {
    sql: `SELECT $1::uuid AS issue_id,h.field,h.before,h.after,h."referenceProjectId" AS reference_project_id
      FROM jsonb_to_recordset($2::jsonb) AS h(field text,before jsonb,after jsonb,"referenceProjectId" uuid)`,
    values: [issue.id, JSON.stringify(changes)],
    worklogRestriction,commentNextAudience,
    referenceProjects: changes.some(change => change.referenceProjectId !== undefined),
  });
}

export function recordImportedIssueHistory(tx:Transaction,source:string,values:readonly unknown[]) {
  return tx.client.query(`
    INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at,worklog_restriction)
    ${source}`,[...values]);
}

// These history values carry source-project configuration names and must retain
// their original read scope when the issue gets a new project.
export function retainIssueHistoryProject(tx: Transaction, ids: readonly string[], projectId: string) {
  return tx.client.query(
    `UPDATE issue_history SET reference_project_id=$2
     WHERE issue_id=ANY($1::uuid[]) AND reference_project_id IS NULL
       AND field IN ('components','category','fixVersions','affectedVersions','securityLevelId')`, [ids,projectId],
  );
}

export async function addIssueWatchers(
  client: IssueConnection, issueId: string, userIds: readonly string[], required = false,
) {
  if (!userIds.length) return false;
  if (!(await siteFeatureEnabled(client, 'watching', true))) {
    if (required) throw siteFeatureDisabled();
    return false;
  }
  return insertIssueWatchers(client, issueId, userIds);
}

// The caller has already checked the watching feature under its settings row lock.
export async function insertIssueWatchers(client: IssueConnection, issueId: string, userIds: readonly string[]) {
  const {rowCount} = await client.query(
    `INSERT INTO issue_watchers(issue_id,user_id)
      SELECT $1,u.id FROM users u WHERE u.id=ANY($2::uuid[]) AND ${selectablePerson('u')}
      ON CONFLICT DO NOTHING`,
    [issueId, userIds],
  );
  return !!rowCount;
}

export async function addIssueWatcherPairs(client:IssueConnection,pairs:readonly {issueId:string;userId:string}[]) {
  if (!pairs.length || !(await siteFeatureEnabled(client,'watching',true))) return;
  const users = pairs.map(pair => pair.userId);
  await client.query(
    `WITH eligible AS MATERIALIZED (
       SELECT u.id FROM users u WHERE u.id=ANY($3::uuid[]) AND ${selectablePerson('u')}
     ) INSERT INTO issue_watchers(issue_id,user_id)
     SELECT w.issue_id,u.id FROM unnest($1::uuid[],$2::uuid[]) AS w(issue_id,user_id)
     JOIN eligible u ON u.id=w.user_id ON CONFLICT DO NOTHING`,
    [pairs.map(pair => pair.issueId),users,[...new Set(users)]],
  );
}
