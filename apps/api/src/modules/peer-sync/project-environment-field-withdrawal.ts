import type {CustomFieldValue} from '@taskcup/shared';
import type {Transaction} from '../../core';
import {removeTransferredFieldValues} from '../customfields';
import {blankSourceValues} from '../issues';
import type {EnvironmentDestination} from './project-environment-write';
import type {ProjectWrite} from './project-events';

const portion=1000;
type Transferred={remoteId:string;binding:string;issueId:string;baseline:Record<string,CustomFieldValue>|null};

// Statistics may be older than a large transfer. A bitmap scan would then read every issue of the project for each portion.
export async function withdrawalRows(client:Transaction['client'],siteId:string,after:string,limit:number) {
  await client.query('SET LOCAL enable_bitmapscan=off');
  const {rows}=await client.query<Transferred>(`WITH page AS MATERIALIZED (SELECT id,issue_id,remote_id FROM peer_sync_bindings
      WHERE site_id=$1 AND remote_id>$2 ORDER BY remote_id LIMIT $3)
    SELECT p.remote_id AS "remoteId",p.id AS binding,p.issue_id AS "issueId",
      (SELECT v.baseline FROM peer_project_environment_values v WHERE v.binding_id=p.id AND v.kind='fields') AS baseline FROM page p ORDER BY p.remote_id`,[siteId,after,limit]);
  await client.query('SET LOCAL enable_bitmapscan=DEFAULT');
  return rows;
}

// Takes the source's values, also those the history of edits made here shows, out of hidden fields that will be shown again.
// One portion follows each reading of the source list that confirms the closing. Fields closed together advance together, from
// one remote id to the next. Answers whether any field is done.
export async function withdrawPortion(tx:ProjectWrite,{siteId}:EnvironmentDestination,read:string[]) {
  const {client}=tx;
  const {rows:fields}=await client.query<{id:string;local:string;after:string}>(`SELECT remote_id AS id,local_id AS local,withdrawn_after AS after
    FROM peer_project_environment_refs WHERE site_id=$1 AND kind='field' AND absence='withdrawing' AND remote_id=ANY($2) ORDER BY withdrawn_after`,[siteId,read]);
  const after=fields[0]?.after;
  if (after===undefined) return false;
  const current=fields.filter(field=>field.after===after),locals=current.map(field=>field.local);
  const rows=await withdrawalRows(client,siteId,after,portion);
  await blankSourceValues(tx,`SELECT b.issue_id,field.id AS field_id,nullif(v.baseline->field.id,'null'::jsonb) AS value
    FROM peer_sync_bindings b CROSS JOIN unnest($2::text[]) field(id)
    LEFT JOIN peer_project_environment_values v ON v.binding_id=b.id AND v.kind='fields' WHERE b.id=ANY($1::uuid[]) AND b.issue_id IS NOT NULL`,
  [rows.map(row=>row.binding),locals]);
  const transferred=rows.flatMap(({binding,issueId,baseline})=>locals.flatMap(fieldId=>baseline?.[fieldId]==null?[]:[{binding,issueId,fieldId,value:baseline[fieldId]}]));
  if (transferred.length) {
    tx.recordChanges(await removeTransferredFieldValues(client,transferred));
    await client.query(`UPDATE peer_project_environment_values SET baseline=baseline||$2 WHERE kind='fields' AND binding_id=ANY($1)`,
      [[...new Set(transferred.map(row=>row.binding))],Object.fromEntries(locals.map(local=>[local,null]))]);
  }
  const finished=rows.length<portion;
  await client.query(`UPDATE peer_project_environment_refs SET absence=$3,withdrawn_after=$4 WHERE site_id=$1 AND kind='field' AND remote_id=ANY($2)`,
    [siteId,current.map(field=>field.id),finished?'kept':'withdrawing',finished?null:rows.at(-1)!.remoteId]);
  return finished;
}
