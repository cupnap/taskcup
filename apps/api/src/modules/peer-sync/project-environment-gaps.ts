import type {Transaction} from '../../core';
import type {EnvironmentIssue,SourceEnvironment,SourceField} from './project-environment';
import type {EnvironmentDestination} from './project-environment-write';
import {reportProblems} from './project-reports';

// What the source closed, could not hand over or did not answer, by name and never by value.
export async function reportCatalogueGaps(tx:Transaction,target:EnvironmentDestination,env:SourceEnvironment) {
  const chosen=(env.fields??[]).filter(field=>target.mapping.fields?.[field.id]!=='skip'),closed=(field:SourceField)=>field.readable===false;
  // A closed field that was transferred before is named together with the fields that left the list.
  const {rows:known}=await tx.client.query<{id:string}>("SELECT remote_id AS id FROM peer_project_environment_refs WHERE site_id=$1 AND kind='field'",[target.siteId]);
  const transferred=new Set(known.map(row=>row.id));
  const named=(fields:SourceField[])=>fields.map(field=>({id:'field:'+field.id,values:[field.name]}));
  const rows=[
    ...named(chosen.filter(field=>field.unread && !field.awaited && !closed(field))).map(row=>({...row,reason:'unread-field'})),
    ...named(chosen.filter(field=>closed(field) && !field.unverified && !transferred.has(field.id))).map(row=>({...row,reason:'closed-field'})),
    ...env.incomplete?.length?[{id:'catalogue',values:env.incomplete.map(part=>part.name),reason:'unread-source'}]:[],
  ];
  await tx.client.query(`DELETE FROM peer_project_reports r WHERE site_id=$1 AND (remote_id LIKE 'field:%' OR remote_id='catalogue')
    AND reason IN ('unread-field','closed-field','unread-source')
    AND NOT EXISTS(SELECT FROM jsonb_to_recordset($2::jsonb) x(id text,reason text) WHERE x.id=r.remote_id AND x.reason=r.reason)`,
  [target.siteId,JSON.stringify(rows.map(({id,reason})=>({id,reason})))]);
  await reportProblems(tx,target.siteId,rows);
}

// An issue keeps the values that could not be read, and the containers the project does not list keep theirs in the source.
export async function reportIssueGaps(tx:Transaction,target:EnvironmentDestination,rows:EnvironmentIssue[]) {
  const unread=new Set(rows.flatMap(({issue})=>issue.environment?.unread??[]).filter(id=>target.mapping.fields?.[id]!=='skip'));
  const names=unread.size?new Map((await tx.client.query<{id:string;name:string}>(`SELECT field->>'id' AS id,field->>'name' AS name
    FROM peer_project_passes p CROSS JOIN jsonb_array_elements(p.environment->'fields') field WHERE p.site_id=$1`,[target.siteId])).rows
    .filter(field=>unread.has(field.id)).map(field=>[field.id,field.name])):new Map<string,string>();
  const kept=rows.flatMap(({issue})=>issue.environment?.fields?[{issue,names:(issue.environment.unread??[]).flatMap(id=>names.get(id)??[])}]:[]);
  const outside=rows.flatMap(({issue})=>issue.environment?.unlinked?[{issue,names:issue.environment.unlinked.map(container=>container.name)}]:[]);
  for (const [reason,issues] of [['unread-field',kept],['unlinked-project',outside]] as const) {
    const read=issues.filter(row=>!row.names.length).map(row=>row.issue.id);
    if (read.length) await tx.client.query('DELETE FROM peer_project_reports WHERE site_id=$1 AND reason=$2 AND remote_id=ANY($3)',[target.siteId,reason,read]);
    await reportProblems(tx,target.siteId,issues.filter(row=>row.names.length)
      .map(({issue,names})=>({id:issue.id,reason,values:names,issueId:issue.id,issueKey:issue.key})));
  }
}
