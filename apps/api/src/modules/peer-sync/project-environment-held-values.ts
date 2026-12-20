import type {Transaction} from '../../core';
import type {EnvironmentIssue} from './project-environment';
import {bringsField} from './project-environment-fields-unlisted';
import {otherAssigneesField} from './providers/source-assignees';

// The values of these issues wait until the source confirms which of its fields are open. Until they are written, a rule of the
// project must not take a missing value for an empty one. Returns the rows with the fields that are unknown because of that alone.
export async function holdValues(tx:Transaction,siteId:string,rows:EnvironmentIssue[]):Promise<EnvironmentIssue[]> {
  const waiting=rows.map(row=>({issue:row.issueId,fresh:Boolean(row.fresh),fields:[
    ...Object.keys(row.issue.environment?.fields??{}).filter(id=>bringsField(row,id)),
    ...row.issue.environment?.otherAssignees?.length?[otherAssigneesField.id]:[]]}));
  const {rows:marked}=await tx.client.query<{issue:string;fields:string[]}>(`WITH held AS (SELECT x.issue,r.local_id AS field,r.remote_id AS remote
      FROM jsonb_to_recordset($2::jsonb) x(issue uuid,fresh boolean,fields text[]) JOIN peer_project_environment_refs r ON r.site_id=$1 AND r.kind='field'
        AND (x.fresh OR r.remote_id=ANY(x.fields)) AND coalesce(r.absence,'missing') IN ('missing','answered')
      JOIN customfield_definitions d ON d.id=r.local_id
      WHERE NOT EXISTS(SELECT FROM customfield_values v WHERE v.issue_id=x.issue AND v.field_id=r.local_id)
    ), marked AS (INSERT INTO customfield_unknown_values(issue_id,field_id) SELECT issue,field FROM held ON CONFLICT DO NOTHING RETURNING issue_id,field_id)
    SELECT h.issue,array_agg(h.remote) AS fields FROM held h JOIN marked m ON m.issue_id=h.issue AND m.field_id=h.field GROUP BY h.issue`,
  [siteId,JSON.stringify(waiting)]);
  const unknown=new Map(marked.map(row=>[row.issue,row.fields]));
  return rows.map(row=>({...row,...unknown.has(row.issueId)&&{waiting:unknown.get(row.issueId)!}}));
}

// The wait is over: writing the values tells what is known of each. A field that was hidden meanwhile has nothing written.
export async function releaseHeldValues(tx:Transaction,siteId:string,rows:readonly EnvironmentIssue[]) {
  const released=rows.flatMap(({issueId,waiting=[]})=>waiting.map(field=>({issue:issueId,field})));
  if (released.length) await tx.client.query(`DELETE FROM customfield_unknown_values u USING jsonb_to_recordset($2::jsonb) x(issue uuid,field text),
      peer_project_environment_refs r WHERE r.site_id=$1 AND r.kind='field' AND r.remote_id=x.field AND coalesce(r.absence,'missing') IN ('missing','answered')
      AND u.issue_id=x.issue AND u.field_id=r.local_id`,
  [siteId,JSON.stringify(released)]);
}
