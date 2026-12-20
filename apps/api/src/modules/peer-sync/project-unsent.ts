import type {Pool} from 'pg';
import type {RichDocument} from '@taskcup/shared';
import {fingerprints} from './field-merge';
import {projectLocalHash} from './project-direction';
import {comparable,type WritebackBaseline} from './project-writeback-merge';
import {writableFields} from './providers/writable-fields';
import {descriptionValue} from './writeback-description';

type Edited={provider:string;baseline:WritebackBaseline;title:string;description:string;document:RichDocument|null;plain:boolean;
  dueDate:string|null};
const portion=1000;

// The fields the source takes are compared with the last exchange, as the next turn would compare them.
function unsent(issue:Edited) {
  const {baseline}=issue;
  return Boolean(writableFields.get(issue.provider)?.some(field=>{
    const local=fingerprints({[field]:field==='description'?descriptionValue(issue):issue[field]})[field];
    // A held edit is one unsent edit, whether the source refused it or changed its own value since.
    const held=baseline.held?.[field],known=held?.remote??baseline.remote[field];
    return (local!==baseline.local[field] || held?.local===local) && !(comparable.has(field) && local===known);
  }));
}

// Issues with Taskcup edits that have not reached the source and stay in Taskcup only when the connection is removed.
// A large project takes seconds, so they are counted outside any transaction.
export async function countUnsentIssues(client:Pool,siteIds:string[]) {
  const {rows:[edited]}=await client.query<{ids:string[]|null}>(`SELECT array_agg(b.id) AS ids
    FROM peer_project_passes p JOIN peer_sites s ON s.id=p.source_site_id JOIN peer_sync_bindings b ON b.site_id=p.site_id
    JOIN issues i ON i.id=b.issue_id JOIN peer_project_issue_versions v ON v.binding_id=b.id
    WHERE p.site_id=ANY($1) AND p.direction='both' AND s.provider=ANY($2) AND b.state<>'remote-unavailable' AND b.baseline IS NOT NULL
      AND (v.local_hash<>${projectLocalHash} OR b.baseline?'held')`,[siteIds,[...writableFields.keys()]]);
  const ids=edited!.ids??[];
  let count=0;
  for (let start=0;start<ids.length;start+=portion) {
    const {rows}=await client.query<Edited>(`SELECT s.provider,b.baseline,i.title,i.description,i.description_doc AS document,
      i.description_plain AS plain,i.due_date::text AS "dueDate" FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id
      JOIN peer_project_passes p ON p.site_id=b.site_id JOIN peer_sites s ON s.id=p.source_site_id WHERE b.id=ANY($1)`,[ids.slice(start,start+portion)]);
    count+=rows.filter(unsent).length;
  }
  return count;
}
