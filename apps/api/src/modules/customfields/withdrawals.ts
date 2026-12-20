import type {Transaction} from '../../core';
import {blankSourceValues,type IssueConnection} from '../issues';
import type {FieldValue} from './validation';
import {removeTransferredFieldValues} from './values';

// Nobody could fill a hidden field in an issue that arrived meanwhile. Once the field is in sight again, its value stays unknown
// only where a source can still answer: in an issue brought by a connection that works and names the field.
export const forgetUnanswerable=(client:IssueConnection,projectId:string,fieldIds:readonly string[])=>client.query(`DELETE FROM customfield_unknown_values u
  USING issues i WHERE i.id=u.issue_id AND i.project_id=$1 AND u.field_id=ANY($2::uuid[]) AND u.arrived AND NOT EXISTS (SELECT FROM peer_sync_bindings b
    JOIN peer_project_passes p ON p.site_id=b.site_id AND p.state<>'disconnected'
    JOIN peer_project_environment_refs r ON r.site_id=b.site_id AND r.kind='field' AND r.local_id=u.field_id WHERE b.issue_id=u.issue_id)`,
[projectId,fieldIds]);

// What a source says about the fields it brought into a project: a hidden one is out of sight there with everything it holds,
// one that is open (null) returns. Fields it does not name stay as they are. Answers whether any returned.
export async function withdrawProjectFields(tx:Transaction,projectId:string,fields:{id:string;hidden:boolean|null}[]) {
  const closed=fields.filter(field=>field.hidden!==null),open=fields.filter(field=>field.hidden===null);
  const {rows:returned}=await tx.client.query<{id:string}>(`DELETE FROM customfield_withdrawals WHERE project_id=$1 AND field_id=ANY($2::uuid[])
    AND field_id<>ALL($3::uuid[]) RETURNING field_id AS id`,[projectId,open.map(field=>field.id),closed.map(field=>field.id)]);
  const {rows:changed}=await tx.client.query<{id:string;hidden:boolean}>(`INSERT INTO customfield_withdrawals AS w(project_id,field_id,hidden,owned)
    SELECT DISTINCT ON (id) $1::uuid,id,hidden,EXISTS(SELECT FROM customfield_definitions d WHERE d.id=f.id AND d.owner_project_id=$1)
      FROM jsonb_to_recordset($2::jsonb) f(id uuid,hidden boolean) ORDER BY id,hidden DESC
    ON CONFLICT(project_id,field_id) DO UPDATE SET hidden=excluded.hidden WHERE w.hidden<>excluded.hidden RETURNING field_id AS id,hidden`,
  [projectId,JSON.stringify(closed)]);
  const shown=[...returned,...changed.filter(field=>!field.hidden)].map(field=>field.id);
  if (shown.length) await forgetUnanswerable(tx.client,projectId,shown);
  if (returned.length || changed.length) tx.publish({type:'query.fields.changed',payload:{}});
  return returned.length>0;
}

export type ClosedField={id:string;name:string};
// The fields hidden in a project. Its forms do without them, its rules hold, and its templates and archives name them.
export const closedFields=async(client:IssueConnection,projectId:string)=>
  new Map((await client.query<ClosedField>(`SELECT d.id,d.name FROM customfield_withdrawals w
    JOIN customfield_definitions d ON d.id=w.field_id WHERE w.project_id=$1 AND w.hidden ORDER BY lower(d.name),d.id`,[projectId])).rows.map(field=>[field.id,field]));
export const closedFieldNames=(closed:ReadonlyMap<string,ClosedField>)=>closed.size?{closedFields:[...closed.values()].map(({name})=>name)}:{};

// A field of one project that is hidden there has no name anywhere else either.
export const withdrawnDefinition=(field:string)=>`EXISTS (SELECT FROM customfield_withdrawals w
  WHERE w.hidden AND w.field_id=${field}.id AND w.project_id=${field}.owner_project_id)`;

// What an event held about a field before its source closed it is not shown any more.
export const shownSince=(field:string,project:string,moment:string)=>`NOT EXISTS (SELECT FROM customfield_withdrawals w
  WHERE w.project_id=${project} AND w.field_id=${field} AND w.closed_at>${moment})`;

const entered=`SELECT CASE WHEN pg_input_is_valid(h.new_value#>>'{}','jsonb') THEN (h.new_value#>>'{}')::jsonb#>'{0,value}' END AS value
  FROM issue_history h WHERE h.issue_id=i.id AND h.field='customFields.'||w.field_id ORDER BY h.created_at DESC,h.id DESC LIMIT 1`;
const brought=`SELECT s.baseline->w.field_id::text AS value FROM peer_sync_bindings b JOIN peer_project_environment_values s ON s.binding_id=b.id AND s.kind='fields'
  WHERE b.issue_id=i.id AND s.baseline ? w.field_id::text LIMIT 1`;

// An issue that leaves the project takes along only what somebody entered into its hidden fields. Without the connection that
// brought a value, the history tells: a source writes none, so it brought whatever the last edit did not leave there.
export async function leaveWithdrawnFields(tx:Transaction,projectId:string,issueIds:readonly string[]) {
  const {rows}=await tx.client.query<{issueId:string;fieldId:string;value:FieldValue}>(`SELECT i.id AS "issueId",w.field_id AS "fieldId",
      CASE WHEN brought.value IS NOT NULL THEN nullif(brought.value,'null'::jsonb) WHEN v.value IS DISTINCT FROM entered.value THEN v.value END AS value
    FROM customfield_withdrawals w CROSS JOIN unnest($2::uuid[]) i(id)
    LEFT JOIN customfield_values v ON v.issue_id=i.id AND v.field_id=w.field_id
    LEFT JOIN LATERAL (${brought}) brought ON true LEFT JOIN LATERAL (${entered}) entered ON true
    WHERE w.project_id=$1 AND w.hidden`,[projectId,issueIds]);
  if (!rows.length) return;
  await blankSourceValues(tx,`SELECT "issueId" AS issue_id,"fieldId" AS field_id,nullif(value,'null'::jsonb) AS value
    FROM jsonb_to_recordset($1::jsonb) x("issueId" uuid,"fieldId" uuid,value jsonb)`,[JSON.stringify(rows)]);
  await removeTransferredFieldValues(tx.client,rows.filter(row=>row.value!==null));
}
