import { issueKeySchema } from '@taskcup/shared';
import { parse } from '../../core';
import type { IssueConnection } from './reader';

export function issueKeyParts(key: string): [string, number] {
  const [project, number] = parse(issueKeySchema, key).split('-');
  return [project!, Number(number)];
}

export async function issueAlias(key: string, client: IssueConnection) {
  const {rows: [alias]} = await client.query<{id: string}>(
    `SELECT coalesce(current.id,moved.issue_id) AS id FROM project_keys k
      LEFT JOIN issues current ON current.project_id=k.project_id AND current.number=$2
      LEFT JOIN issue_ops_key_aliases moved ON moved.project_id=k.project_id AND moved.number=$2
      WHERE k.key=$1`, issueKeyParts(key),
  );
  return alias?.id ?? undefined;
}

export async function issueKeyScope(key: string, client: IssueConnection, includeArchived = false) {
  const live = `i.deleted_at IS NULL${includeArchived ? '' : ' AND i.archived_at IS NULL'}`;
  const {rows: [issue]} = await client.query<{projectId: string; issueId: string}>(
    // The unique key alone selects the row: without statistics the live predicates chose a partial index.
    `WITH i AS MATERIALIZED (
       SELECT id,project_id,deleted_at,archived_at FROM issues
       WHERE project_id=(SELECT id FROM projects WHERE key=$1) AND number=$2
     )
     SELECT i.project_id AS "projectId",i.id AS "issueId" FROM i WHERE ${live}`, issueKeyParts(key),
  );
  if (issue) return issue;
  const alias = await issueAlias(key, client);
  if (!alias) return null;
  const {rows: [current]} = await client.query<{projectId: string; issueId: string}>(
    `SELECT i.project_id AS "projectId",i.id AS "issueId" FROM issues i WHERE i.id=$1 AND ${live}`,
    [alias],
  );
  return current ?? null;
}
