import type {Actor} from '@taskcup/shared';
import type {Transaction} from '../../core';
import type {ProjectDestination} from './project-batch';
import {projectLocalHash} from './project-direction';
import type {SourceIssue} from './project-source';
import type {PeerSyncStore} from './sync-store';
import {issueKeySchema} from '@taskcup/shared';

type Move={binding:string;issue:string;previous:string;key:string};

// Follow the owner of each destination. Only closed cycles need a simultaneous exchange.
function closedCycles(moves:Move[]) {
  const owner=new Map(moves.map(move=>[move.previous,move]));
  const visited=new Set<Move>(),cycles:Move[]=[];
  for (const start of moves) {
    const path=new Set<Move>();
    let next:Move|undefined=start;
    while (next && !visited.has(next)) {
      visited.add(next);
      path.add(next);
      next=owner.get(next.key);
    }
    while (next && path.delete(next)) {
      cycles.push(next);
      next=owner.get(next.key);
    }
  }
  return cycles;
}

export async function exchangeVerifiedKeys(tx:Transaction,store:PeerSyncStore,actor:Actor,target:ProjectDestination,issues:SourceIssue[]) {
  const claims=issues.filter(issue=>issue.availability==='available' && issueKeySchema.safeParse(issue.key).success)
    .map(({id,key})=>({id,key}));
  if (claims.length<2) return;
  const {rows}=await tx.client.query<Move>(`WITH claims AS (SELECT id,key,count(*) OVER(PARTITION BY key) AS owners
      FROM jsonb_to_recordset($2::jsonb) i(id text,key text))
    SELECT b.id AS binding,i.id AS issue,b.remote_key AS previous,c.key FROM claims c
    JOIN peer_sync_bindings b ON b.site_id=$1 AND b.remote_id=c.id JOIN peer_project_issue_versions v ON v.binding_id=b.id
    JOIN issues i ON i.id=b.issue_id AND i.project_id=$3 WHERE c.owners=1 AND b.remote_key<>c.key
      AND i.deleted_at IS NULL AND i.archived_at IS NULL AND i.security_level_id IS NULL AND ($4 OR v.local_hash=${projectLocalHash})
    ORDER BY i.id FOR UPDATE OF i,b`,[target.siteId,JSON.stringify(claims),target.projectId,target.direction==='both']);
  if (rows.length<2) return;
  const visible=await store.access.can(actor,'issue.view',{projectId:target.projectId,issueIds:rows.map(row=>row.issue)},tx.client);
  const cycles=closedCycles(rows.filter(row=>visible.has(row.issue)));
  if (!cycles.length) return;
  // The key uniqueness constraint is immediate. Other sessions see either complete assignment.
  await tx.client.query('UPDATE peer_sync_bindings SET remote_key=NULL WHERE id=ANY($1)',[cycles.map(row=>row.binding)]);
  await tx.client.query(`UPDATE peer_sync_bindings b SET remote_key=c.key FROM jsonb_to_recordset($1::jsonb) c(binding uuid,key text)
    WHERE b.id=c.binding`,[JSON.stringify(cycles)]);
  await tx.client.query(`UPDATE peer_project_issue_retries SET ready=true WHERE site_id=$1 AND NOT ready AND remote_key=ANY($2)`,
    [target.siteId,cycles.map(row=>row.previous)]);
}
