import { issueVersionIdsSchema, type Actor, type IssueSummary } from '@taskcup/shared';
import { type Transaction } from '../../core';
import { recordIssueChangesFrom, registerIssueExtension, type IssueConnection } from '../issues';
import { lockVersionReferences, missingVersion, requireIdleVersions } from './store';

const fields = ['fixVersions', 'affectedVersions'] as const;
export type IssueVersionField = typeof fields[number];
type VersionRef = {id: string; name: string};
type Membership = VersionRef & {issueId: string; field: IssueVersionField};
const readCache = new WeakMap<readonly IssueSummary[], Promise<Membership[]>>();

export function restoreIssueVersionsFrom(tx:Transaction,source:string,values:readonly unknown[]) {
  return tx.client.query(`INSERT INTO release_issue_versions(project_id,issue_id,field,version_id) ${source}`,[...values]);
}

// Callers bind the project and optional version after checking project access.
export function fixVersionIssueIds(project: string, version?: string) {
  return `SELECT issue_id FROM release_issue_versions WHERE project_id=${project} AND field='fixVersions'
    ${version ? 'AND version_id=' + version : ''}`;
}

export async function validateVersionIds(
  client: IssueConnection, projectId: string, ids: readonly string[], existing: readonly string[] = [],
) {
  if (!ids.length) return [];
  const added = ids.filter(id => !existing.includes(id));
  await lockVersionReferences(client, added);
  const {rows} = await client.query<VersionRef>(
    'SELECT id,name FROM release_versions WHERE project_id=$1 AND id=ANY($2::uuid[]) AND (NOT archived OR id=ANY($3::uuid[])) ORDER BY id',
    [projectId, ids, existing],
  );
  if (rows.length !== ids.length) throw missingVersion();
  await requireIdleVersions(client, added, true);
  return rows;
}

// A field default can follow a queued replacement while its stored
// definition waits for the worker to finish. Explicit selections use validation.
export async function replacementVersionDefaults(client: IssueConnection, projectId: string, ids: readonly string[]) {
  const {rows} = await client.query<{id: string | null}>(
    `SELECT CASE WHEN t.id IS NULL THEN defaults.id ELSE t.target_id END AS id
     FROM unnest($1::uuid[]) WITH ORDINALITY AS defaults(id,ordinal)
     LEFT JOIN release_version_transfers t ON t.source_id=defaults.id AND t.project_id=$2 AND t.state<>'completed'
     ORDER BY defaults.ordinal`, [ids, projectId],
  );
  return [...new Set(rows.flatMap(({id}) => id ? [id] : []))];
}

async function save(tx: Transaction, issue: IssueSummary, field: IssueVersionField, ids: string[]) {
  const {client} = tx;
  const {rows: before} = await client.query<VersionRef>(
    `SELECT v.id,v.name FROM release_issue_versions m JOIN release_versions v ON v.id=m.version_id
      WHERE m.issue_id=$1 AND m.field=$2 ORDER BY v.id`,
    [issue.id, field],
  );
  const existing = before.map(({id}) => id);
  const after = await validateVersionIds(client, issue.projectId, ids, existing);
  if (existing.length === after.length && after.every(({id}, index) => id === existing[index])) return;
  await client.query(
    'DELETE FROM release_issue_versions WHERE issue_id=$1 AND field=$2 AND NOT (version_id=ANY($3::uuid[]))',
    [issue.id, field, ids],
  );
  if (ids.some(id => !existing.includes(id))) {
    await client.query(
      `INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
       SELECT $1,$2,$3,id FROM unnest($4::uuid[]) AS ids(id) ON CONFLICT DO NOTHING`,
      [issue.projectId, issue.id, field, ids],
    );
  }
  return {before: JSON.stringify(before), after: JSON.stringify(after)};
}

function present<T>(field: IssueVersionField, select: (membership: VersionRef) => T) {
  return async (issues: readonly IssueSummary[], _actor: Actor, client: IssueConnection) => {
    let promise = readCache.get(issues);
    if (!promise) {
      promise = client.query<Membership>(
        `SELECT m.issue_id AS "issueId",m.field,v.id,v.name
         FROM release_issue_versions m JOIN release_versions v ON v.id=m.version_id
         WHERE m.issue_id=ANY($1::uuid[]) ORDER BY v.position,v.id`,
        [issues.map(({id}) => id)],
      ).then(result => result.rows);
      readCache.set(issues, promise);
    }
    const result = new Map<string, T[]>();
    for (const row of await promise) {
      if (row.field !== field) continue;
      let ids = result.get(row.issueId);
      if (!ids) result.set(row.issueId, ids = []);
      ids.push(select(row));
    }
    return result;
  };
}

export function registerVersionIssueExtensions() {
  for (const key of fields) {
    registerIssueExtension({
      key,
      create: {
        schema: issueVersionIdsSchema.optional(),
        async save(tx, issue, ids) {
          if (ids?.length) await save(tx, issue, key, ids);
        },
      },
      update: {
        schema: issueVersionIdsSchema,
        save: (tx, issue, ids) => save(tx, issue, key, ids ?? []),
      },
      history: {
        labelKey: 'releases.' + key,
        format: values => values.map(value => {
          const versions = typeof value === 'string' ? JSON.parse(value) as VersionRef[] : [];
          return versions.map(({name}) => name).join(', ') || null;
        }),
      },
      present: present(key, ({id}) => id),
      listGroups: present(key, ({id, name}) => ({id, name})),
    });
  }
}

export async function moveVersionMembers(
  tx: Transaction, actorId: string, projectId: string, sourceId: string, targetId: string | null,
  unfinishedOnly: boolean, cursor: string | null, size: number,
) {
  const {client} = tx;
  const {rows} = await client.query<{issue_id: string}>(
    `SELECT DISTINCT issue_id FROM release_issue_versions
       WHERE version_id=$1 ${cursor ? 'AND issue_id>$3' : ''} ORDER BY issue_id LIMIT $2`,
    cursor ? [sourceId, size, cursor] : [sourceId, size],
  );
  const ids = rows.map(row => row.issue_id);
  if (!ids.length) return ids;
  await client.query('SELECT id FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE', [ids]);
  await recordIssueChangesFrom(tx, actorId, {
    cte: `removed AS (
        DELETE FROM release_issue_versions m USING issues i,issue_statuses s
        WHERE m.issue_id=ANY($1::uuid[]) AND m.version_id=$2
          AND i.id=m.issue_id AND s.id=i.status_id
          AND (NOT $3::boolean OR (m.field='fixVersions' AND s.category<>'done' AND i.deleted_at IS NULL))
        RETURNING m.issue_id,m.field
      ), assigned AS (
        INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
        SELECT $4,issue_id,field,$5 FROM removed WHERE $5::uuid IS NOT NULL ON CONFLICT DO NOTHING
      ), touched AS (
        UPDATE issues i SET updated_at=statement_timestamp()
        FROM (SELECT DISTINCT issue_id FROM removed) r WHERE i.id=r.issue_id
      ), membership AS (
        SELECT a.issue_id,a.field,v.id,v.name FROM removed a
        JOIN release_issue_versions m USING(issue_id,field) JOIN release_versions v ON v.id=m.version_id
      ), replacement AS (
        SELECT issue_id,field,id,name FROM membership WHERE id<>$2
        UNION
        SELECT a.issue_id,a.field,v.id,v.name FROM removed a JOIN release_versions v ON v.id=$5
      )`,
    sql: `SELECT b.issue_id,b.field,to_jsonb(b.snapshot::text) AS before,
        to_jsonb(coalesce(a.snapshot,'[]'::jsonb)::text) AS after
      FROM (
        SELECT issue_id,field,jsonb_agg(jsonb_build_object('id',id,'name',name) ORDER BY id) AS snapshot
        FROM membership GROUP BY issue_id,field
      ) b LEFT JOIN (
        SELECT issue_id,field,jsonb_agg(jsonb_build_object('id',id,'name',name) ORDER BY id) AS snapshot
        FROM replacement GROUP BY issue_id,field
      ) a USING(issue_id,field)`,
    values: [ids, sourceId, unfinishedOnly, projectId, targetId],
  });
  return ids;
}

// A project transfer can restore an archived version to its original issues.
export async function syncVersionAssignments(tx:Transaction,projectId:string,assignments:{id:string;field:IssueVersionField;ids:string[]}[]) {
  if (!assignments.length) return;
  const ids=[...new Set(assignments.flatMap(row=>row.ids))];
  await lockVersionReferences(tx.client,ids);
  await requireIdleVersions(tx.client,ids,true);
  const values=[projectId,JSON.stringify(assignments)];
  const pending='jsonb_to_recordset($2::jsonb) d(id uuid,field text,ids uuid[])';
  await tx.client.query(`DELETE FROM release_issue_versions m USING ${pending} WHERE m.project_id=$1 AND m.issue_id=d.id
    AND m.field=d.field AND NOT m.version_id=ANY(d.ids)`,values);
  await tx.client.query(`INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
    SELECT $1,id,field,unnest(ids) FROM ${pending} ON CONFLICT DO NOTHING`,values);
}
