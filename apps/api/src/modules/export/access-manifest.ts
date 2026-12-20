import {tokenAllows, type Actor} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, visibleIssues} from '../../core';
import {hasValue} from './formats';
import type {ExportLayout, ExportRecord} from './service';

export const exportAccessChanged = () =>
  new ApiError(409, 'EXPORT_ACCESS_CHANGED', 'Export access changed. Start a new export.');

type FieldScope = {field_id: string; project_id: string; type_id: string; reference_project: string | null; closed_at?: string | null};
type WorklogScope = {id: string; project_id: string; restriction: string | null};
export type ExportAccessManifest = {
  related?: string[];
  attachmentProjects?: string[];
  fields?: FieldScope[];
  worklogs?: WorklogScope[];
};

export async function checkExportIssues(client: PoolClient, access: AccessService, actor: Actor, ids: string[]) {
  if (!ids.length) return;
  if (!tokenAllows(actor, 'issue.view')) throw exportAccessChanged();
  const visible = visibleIssues(access, actor);
  const {rows: [allowed]} = await client.query<{total: number}>(`
    SELECT count(*)::int AS total FROM (${visible.sql}) i
    WHERE i.id=ANY($${visible.values.length + 1}::uuid[])
      AND i.project_id NOT IN (SELECT policy_blocked_projects('export'))`, [...visible.values, ids]);
  if (allowed!.total !== ids.length) throw exportAccessChanged();
}

export async function snapshotExportAccess(client: PoolClient, access: AccessService, actor: Actor,
  layout: ExportLayout, records: ExportRecord[]): Promise<ExportAccessManifest> {
  const related = new Set(records.flatMap(record => record.access?.related ?? []));
  const attachmentProjects = [...new Set(records.flatMap(record => record.access?.attachmentProject ?? []))];
  const customColumns = layout.names.filter(name => /^cf\[[a-f\d-]{36}\]$/iu.test(name));
  const customValues = customColumns.length ? records.flatMap(({row}) =>
    customColumns.filter(name => hasValue(row[name])).map(name => ({issue_id: row.id, field_id: name.slice(3, -1)}))) : [];
  const fields = customValues.length ? (await client.query<FieldScope>(`
    SELECT DISTINCT d.id AS field_id,i.project_id,i.type_id,CASE d.kind
      WHEN 'project' THEN v.text_value::uuid WHEN 'version' THEN i.project_id WHEN 'versions' THEN i.project_id
    END AS reference_project,w.closed_at::text
    FROM jsonb_to_recordset($1::jsonb) selected(issue_id uuid,field_id uuid)
    JOIN issues i ON i.id=selected.issue_id JOIN customfield_definitions d ON d.id=selected.field_id
    JOIN customfield_values v ON v.issue_id=i.id AND v.field_id=d.id
    LEFT JOIN customfield_withdrawals w ON w.project_id=i.project_id AND w.field_id=d.id`, [JSON.stringify(customValues)])).rows : [];

  const logColumns = ['worklogAuthor', 'worklogDate', 'worklogComment'].filter(name => layout.names.includes(name));
  const worklogIssues = logColumns.length ? records.filter(({row}) => logColumns.some(name => hasValue(row[name])))
    .map(({row}) => row.id) : [];
  const worklogs = worklogIssues.length ? (await client.query<WorklogScope>(`
    WITH candidates AS MATERIALIZED (
      SELECT id,issue_id,project_id,restriction,started_at FROM worklog_entries WHERE issue_id=ANY($1::uuid[])
    ), subjects AS MATERIALIZED (
      SELECT project_id,permission_subjects($2,project_id,false) AS tokens FROM (SELECT DISTINCT project_id FROM candidates) p
    )
    SELECT DISTINCT ON (w.issue_id) w.id,w.project_id,w.restriction FROM candidates w JOIN subjects s USING(project_id)
    WHERE w.restriction IS NULL OR w.restriction=ANY(s.tokens) ORDER BY w.issue_id,w.started_at DESC,w.id DESC`,
  [worklogIssues, actor.id])).rows : [];

  const aggregateColumns = ['aggregateOriginalEstimate', 'aggregateRemainingEstimate', 'aggregateTimeSpent'];
  if (aggregateColumns.some(name => layout.names.includes(name))) {
    const parents = records.filter(({row}) => aggregateColumns.some(name => hasValue(row[name]))).map(({row}) => row.id);
    if (parents.length) {
      const visible = visibleIssues(access, actor);
      const {rows} = await client.query<{id: string}>(`
        SELECT child.id FROM (${visible.sql}) child JOIN issue_types t ON t.id=child.type_id AND t.subtask
        WHERE child.parent_id=ANY($${visible.values.length + 1}::uuid[])
          AND (child.worklog_original IS NOT NULL OR child.worklog_remaining IS NOT NULL OR child.worklog_spent IS NOT NULL)`,
      [...visible.values, parents]);
      for (const {id} of rows) related.add(id);
    }
  }
  return {
    ...(related.size && {related: [...related]}),
    ...(attachmentProjects.length && {attachmentProjects}),
    ...(fields.length && {fields}),
    ...(worklogs.length && {worklogs}),
  };
}

export async function checkExportManifest(client: PoolClient, access: AccessService, actor: Actor,
  ids: string[], manifests: ExportAccessManifest[]) {
  await checkExportIssues(client, access, actor, [...new Set([...ids, ...manifests.flatMap(value => value.related ?? [])])]);
  const attachmentProjects = [...new Set(manifests.flatMap(value => value.attachmentProjects ?? []))];
  if (attachmentProjects.length && (await client.query(`
    SELECT FROM policy_blocked_projects('attachments') p WHERE p=ANY($1::uuid[]) LIMIT 1`, [attachmentProjects])).rowCount)
    throw exportAccessChanged();
  const fields = manifests.flatMap(value => value.fields ?? []);
  if (fields.length) {
    const scope = access.accessibleProjects(actor, 'project.view');
    const result = await client.query(`
      WITH allowed AS MATERIALIZED (${scope.sql})
      SELECT FROM jsonb_to_recordset($${scope.values.length + 1}::jsonb)
        f(field_id uuid,project_id uuid,type_id uuid,reference_project uuid,closed_at timestamptz)
      LEFT JOIN customfield_definitions d ON d.id=f.field_id
      LEFT JOIN customfield_withdrawals w ON w.project_id=f.project_id AND w.field_id=f.field_id
      WHERE d.id IS NULL OR w.closed_at IS DISTINCT FROM f.closed_at OR customfield_visible(d,f.project_id,f.type_id) IS NOT TRUE
        OR (f.reference_project IS NOT NULL AND f.reference_project NOT IN (SELECT id FROM allowed)) LIMIT 1`,
    [...scope.values, JSON.stringify(fields)]);
    if (result.rowCount) throw exportAccessChanged();
  }
  const worklogs = manifests.flatMap(value => value.worklogs ?? []);
  if (worklogs.length) {
    const result = await client.query(`
      WITH saved AS MATERIALIZED (
        SELECT * FROM jsonb_to_recordset($1::jsonb) w(id uuid,project_id uuid,restriction text)
      ), projects AS (
        SELECT project_id FROM saved UNION SELECT current.project_id FROM saved JOIN worklog_entries current USING(id)
      ), subjects AS MATERIALIZED (
        SELECT project_id,permission_subjects($2,project_id,false) AS tokens FROM projects
      )
      SELECT FROM saved s JOIN subjects prior USING(project_id)
      LEFT JOIN worklog_entries current ON current.id=s.id LEFT JOIN subjects live ON live.project_id=current.project_id
      WHERE (s.restriction IS NOT NULL AND (s.restriction=ANY(prior.tokens)) IS NOT TRUE)
         OR (current.restriction IS NOT NULL AND (current.restriction=ANY(live.tokens)) IS NOT TRUE) LIMIT 1`,
    [JSON.stringify(worklogs), actor.id]);
    if (result.rowCount) throw exportAccessChanged();
  }
}
