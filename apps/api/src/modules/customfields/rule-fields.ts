import type {IssueConnection} from '../issues';

export type ValueKey = {issueId: string; fieldId: string};
const keys = 'jsonb_to_recordset($1::jsonb) x("issueId" uuid,"fieldId" uuid)';

// A field deleted meanwhile has no value left to wait for.
export async function noteUnknownValues(client: IssueConnection, values: readonly ValueKey[]) {
  if (values.length) await client.query(`INSERT INTO customfield_unknown_values(issue_id,field_id)
    SELECT x."issueId",x."fieldId" FROM ${keys} JOIN customfield_definitions d ON d.id=x."fieldId" ON CONFLICT DO NOTHING`, [JSON.stringify(values)]);
}

export async function noteKnownValues(client: IssueConnection, values: readonly ValueKey[]) {
  if (values.length) await client.query(`DELETE FROM customfield_unknown_values u USING ${keys}
    WHERE u.issue_id=x."issueId" AND u.field_id=x."fieldId"`, [JSON.stringify(values)]);
}

// The rules an archive or a template brought over a field the project has already.
export async function awaitConfirmation(client: IssueConnection, projectId: string, fieldIds: readonly string[]) {
  if (fieldIds.length) await client.query(`INSERT INTO customfield_unconfirmed_rules(project_id,field_id)
    SELECT $1,id FROM customfield_definitions WHERE id=ANY($2::uuid[]) ON CONFLICT DO NOTHING`, [projectId, fieldIds]);
}

// A workflow that no longer names a field leaves nothing to confirm.
export async function forgetUnconfirmedRules(client: IssueConnection, projectId: string, named: ReadonlySet<string>) {
  await client.query('DELETE FROM customfield_unconfirmed_rules WHERE project_id=$1 AND field_id<>ALL($2::uuid[])', [projectId, [...named]]);
}

// Hidden: the source closed the field. Unconfirmed: nobody has confirmed the rules over it. Neither: its value is unknown.
export type HeldField = {id: string; name: string; hidden: boolean; unconfirmed: boolean};
export type HeldFields = ReadonlyMap<string, HeldField>;

// The fields whose rules an administrator may have to settle, for each of these issues of a project.
export async function heldRuleFields(client: IssueConnection, projectId: string, issueIds: readonly string[]): Promise<Map<string, HeldFields>> {
  const {rows} = await client.query<HeldField & {issueId: string | null}>(`
    SELECT NULL::uuid AS "issueId",d.id,d.name,bool_or(hidden) AS hidden,bool_or(NOT hidden) AS unconfirmed FROM (
      SELECT field_id,true AS hidden FROM customfield_withdrawals WHERE project_id=$1 AND hidden
      UNION ALL SELECT field_id,false FROM customfield_unconfirmed_rules WHERE project_id=$1
    ) held JOIN customfield_definitions d ON d.id=held.field_id GROUP BY d.id,d.name
    UNION ALL SELECT u.issue_id,d.id,d.name,false,false FROM customfield_unknown_values u JOIN customfield_definitions d ON d.id=u.field_id
    WHERE u.issue_id=ANY($2::uuid[]) AND NOT EXISTS (SELECT FROM customfield_values v WHERE v.issue_id=u.issue_id AND v.field_id=u.field_id)
    ORDER BY name,id`, [projectId, issueIds]);
  const project = rows.filter(row => row.issueId === null);
  return new Map(issueIds.map(id => [id, new Map([...rows.filter(row => row.issueId === id), ...project].map(field => [field.id, field]))]));
}
