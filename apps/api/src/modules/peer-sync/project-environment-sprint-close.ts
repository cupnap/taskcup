import type {Actor} from '@taskcup/shared';
import {restoreSprintMemberships} from '../boards';
import type {Transaction} from '../../core';
import type {EnvironmentDestination} from './project-environment-write';
import type {PeerSyncStore} from './sync-store';

// Close observed local memberships before importing a potentially earlier
// completion time. A local assignment or an inaccessible member blocks closure.
export async function releaseSprintMembers(tx:Transaction,actor:Actor,target:EnvironmentDestination,store:PeerSyncStore,sprint:string) {
  const {rows}=await tx.client.query<{id:string;binding:string|null;matches:boolean}>(`SELECT i.id,b.id AS binding,
    v.baseline=to_jsonb(i.board_sprint_id) AS matches FROM issues i
    LEFT JOIN peer_sync_bindings b ON b.site_id=$2 AND b.issue_id=i.id AND i.project_id=$3
    LEFT JOIN peer_project_environment_values v ON v.binding_id=b.id AND v.kind='sprint'
    WHERE i.board_sprint_id=$1 AND i.deleted_at IS NULL ORDER BY i.id LIMIT 51 FOR UPDATE OF i`,[sprint,target.siteId,target.projectId]);
  if (rows.some(row=>!row.binding || !row.matches)) return 'conflict';
  const portion=rows.slice(0,50),ids=portion.map(row=>row.id);
  if (!ids.length) return 'ready';
  if (!(await store.access.can(actor,'board.rank',{projectId:target.projectId},tx.client,'write')) ||
    (await store.access.workflowAllowedIssues(actor,'board.rank',target.projectId,ids,tx.client)).size!==ids.length ||
    (await store.access.can(actor,'issue.edit',{projectId:target.projectId,issueIds:ids},tx.client,'write')).size!==ids.length) return 'conflict';
  await restoreSprintMemberships(tx,target.projectId,ids.map(id=>({id,next:null})));
  await tx.client.query(`UPDATE peer_project_environment_values SET baseline='null'::jsonb
    WHERE binding_id=ANY($1) AND kind='sprint'`,[portion.map(row=>row.binding)]);
  return rows.length===ids.length?'ready':'pending';
}
