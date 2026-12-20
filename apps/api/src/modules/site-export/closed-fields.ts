import {randomUUID} from 'node:crypto';
import type {CustomFieldOption, SiteProjectArchive, SiteProjectImportPreview, WorkflowScheme} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {Transaction} from '../../core';
import {awaitConfirmation, closedFields, withdrawProjectFields} from '../customfields';
import {workflowCustomFields} from '../workflow';

type Connection = Pick<PoolClient,'query'>;
type ArchivedField = NonNullable<SiteProjectArchive['closedFields']>[number];
export type ClosedFieldPlan = ArchivedField & {target:string};

const everyOption = `coalesce((SELECT jsonb_agg(option) FROM (
  SELECT jsonb_array_elements(f.options) AS option UNION
  SELECT jsonb_array_elements(c.options) FROM customfield_contexts c
  WHERE c.field_id=f.id AND customfield_context_matches(c.project_ids,c.type_ids,$1,NULL)) options),'[]')`;

// The rules of a project outlive its archive, also those over fields its source closed. Of such a field the archive holds what
// the rules name: the field itself and the options they compare with, and no value of any issue.
export async function archivedClosedFields(client:Connection,projectId:string,workflow:WorkflowScheme) {
  const closed = await closedFields(client,projectId);
  const named = [...workflowCustomFields(workflow)].filter(id=>closed.has(id));
  if (!named.length) return {};
  const {rows} = await client.query<ArchivedField>(`SELECT f.id,f.name,f.kind,${everyOption} AS options
    FROM customfield_definitions f WHERE f.id=ANY($2::uuid[]) ORDER BY f.id`,[projectId,named]);
  const rules = JSON.stringify(workflow.workflows);
  return {closedFields:rows.map(field=>({...field,options:namedOptions(field.options,rules)}))};
}

function namedOptions(options:CustomFieldOption[],rules:string) {
  const known = new Map(options.map(option=>[option.id,option]));
  const named = new Set([...known.keys()].filter(id=>rules.includes(id)));
  for (const id of named) {
    const {parentId} = known.get(id)!;
    if (parentId && known.has(parentId)) named.add(parentId);
  }
  return [...named].map(id=>known.get(id)!);
}

// Where the rules of the archive will look: a field of the same name and kind that knows the options they name, or a new one.
export async function planClosedFields(client:Connection,projectId:string,archive:Pick<SiteProjectArchive,'closedFields'>):Promise<ClosedFieldPlan[]> {
  const fields = archive.closedFields ?? [];
  if (!fields.length) return [];
  const {rows} = await client.query<ArchivedField>(`SELECT f.id,f.name,f.kind,${everyOption} AS options FROM customfield_definitions f
    WHERE f.name=ANY($2::text[]) AND customfield_applies(f,$1,NULL) ORDER BY (f.owner_project_id=$1) DESC NULLS LAST,f.id`,
  [projectId,fields.map(({name})=>name)]);
  const used = new Set<string>();
  return fields.map(field=>{
    const possible = rows.filter(({id,name,kind,options})=>name===field.name && kind===field.kind && !used.has(id) &&
      field.options.every(option=>options.some(({id:known})=>known===option.id)));
    const target = (possible.find(({id})=>id===field.id) ?? possible[0])?.id ?? randomUUID();
    used.add(target);
    return {...field,target};
  });
}

export async function createClosedFields(client:Connection,projectId:string,fields:ClosedFieldPlan[]) {
  if (!fields.length) return [];
  const {rows} = await client.query<{id:string}>(`INSERT INTO customfield_definitions(id,owner_project_id,name,kind,options)
    SELECT f.target,$1,f.name,f.kind,f.options FROM jsonb_to_recordset($2::jsonb) f(target uuid,name text,kind text,options jsonb)
    WHERE NOT EXISTS (SELECT FROM customfield_definitions d WHERE d.id=f.target) RETURNING id`,[projectId,JSON.stringify(fields)]);
  return rows.map(({id})=>id);
}

// The archive has no values of these fields, so the rules over them wait for an administrator of the restored project. A field
// made for them is as hidden as it was in the source. One the project had before stays as it is.
export async function installClosedFields(tx:Transaction,projectId:string,fields:ClosedFieldPlan[]) {
  const created = await createClosedFields(tx.client,projectId,fields);
  await withdrawProjectFields(tx,projectId,created.map(id=>({id,hidden:true})));
  await awaitConfirmation(tx.client,projectId,fields.map(({target})=>target).filter(id=>!created.includes(id)));
}

// An archive made while a field was open may bring values that the source has closed here since. They are refused, as in a CSV file.
export async function closedValueConflicts(client:Connection,projectId:string,uploadId:string):Promise<SiteProjectImportPreview['conflicts']> {
  const closed = await closedFields(client,projectId);
  if (!closed.size) return [];
  const {rows} = await client.query<{reference:string}>(`WITH brought AS (
      SELECT DISTINCT record->'data'->>'field' AS field,record->'data'->>'name' AS name,record->'data'->>'kind' AS kind
      FROM site_export_project_upload_records WHERE upload_id=$2 AND record->>'kind'='fieldValue'
    ) SELECT DISTINCT target.name AS reference FROM brought b JOIN LATERAL (
      SELECT f.id,f.name FROM customfield_definitions f WHERE f.name=b.name AND f.kind=b.kind AND customfield_applies(f,$1,NULL)
      ORDER BY (f.id::text=b.field) DESC,(f.owner_project_id=$1) DESC NULLS LAST,f.id LIMIT 1
    ) target ON true WHERE target.id=ANY($3::uuid[]) ORDER BY 1 LIMIT 100`,[projectId,uploadId,[...closed.keys()]]);
  return rows.map(({reference})=>({code:'FIELD_CLOSED',reference}));
}
