import type {Transaction} from '../../core';
import {reportProblems} from './project-reports';

// A source may check each kind of its relations for circles by itself or not at all. In Taskcup they become one kind, and issues that
// block each other in a circle can never start. The relation that would close the circle is kept as "relates to" and reported.
type Edge={siteId:string;source:string;target:string};
const reason='link-cycle';
const reportId=(edge:Edge)=>JSON.stringify([edge.source,'link',edge.target]);

export async function closesCycle(tx:Transaction,from:string,to:string) {
  const {rows:[row]}=await tx.client.query<{circular:boolean}>(`WITH RECURSIVE blocked(id) AS (
      SELECT $2::uuid UNION SELECT l.target_id FROM blocked b JOIN issue_links l ON l.kind='blocks' AND l.source_id=b.id
    ) SELECT EXISTS(SELECT FROM blocked WHERE id=$1) AS circular`,[from,to]);
  return row!.circular;
}

export const reportCycle=(tx:Transaction,edge:Edge,blocked:string)=>
  reportProblems(tx,edge.siteId,[{id:reportId(edge),reason,issueId:edge.source,values:[blocked]}]);

export const forgetCycle=(tx:Transaction,edge:Edge)=>
  tx.client.query('DELETE FROM peer_project_reports WHERE site_id=$1 AND remote_id=$2 AND reason=$3',[edge.siteId,reportId(edge),reason]);

// A relation that went away in the source may have opened a circle, so the relations kept as "relates to" are tried again, whoever made
// that link. One a person removed stays removed.
export const recheckCycles=(tx:Transaction,siteId:string)=>tx.client.query(`UPDATE peer_project_links l SET ready=true
  FROM peer_project_reports r WHERE r.site_id=$1 AND r.reason=$2 AND l.site_id=r.site_id AND l.remote_from=r.remote_issue_id
    AND l.remote_to=r.remote_id::jsonb->>2 AND (l.local_link IS NOT NULL OR NOT l.owned) AND NOT l.ready`,[siteId,reason]);
