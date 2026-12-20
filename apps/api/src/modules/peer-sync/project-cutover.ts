import type {Actor,ProjectSyncPending} from '@taskcup/shared';
import type {Database,Transaction} from '../../core';
import {appendAudit,auditActor,auditContext} from '../../core/audit';
import type {PoolClient} from 'pg';
import {ApiError} from '../../core';
import {ProjectInventory} from './project-inventory';
import {detailsMayMiss} from './project-recovery-plan';
import {SourceFailure,type InventoryProgress,type ProjectSource,type SourceIssuePage,type SourceProject} from './project-source';

export async function cutoverIssueIds(db:Database,siteId:string,source:ProjectSource,project:SourceProject) {
  const context={projectKey:project.key},inventory=new ProjectInventory(db,siteId);
  const list=(progress?:InventoryProgress)=>source.cutoverIssueIds?source.cutoverIssueIds(project,progress)
    :listedIssueIds(page=>source.issues(project,{page,watermark:null},context),false,progress);
  if (source.capabilities.changes!=='cursor') return list();
  try {
    const ids=await inventory.complete(list,cursor=>source.changes(project,cursor,context));
    await inventory.clear();
    return ids;
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    if (error.reason!=='retry') await inventory.clear();
    else if (inventory.advanced()) throw new ApiError(409,'PROJECT_CUTOVER_PARTIAL','The source limits how fast it can be read. The checked part is saved: try disconnecting again in a minute.');
    throw error;
  }
}

// `repeats`: the source lists some issues in more than one place.
export async function listedIssueIds(read:(page:string|null)=>Promise<SourceIssuePage>,repeats=false,progress?:InventoryProgress) {
  const saved=await progress?.read()??[];
  const items=new Set(saved.flatMap(({ids})=>ids)),tokens=new Set<string>(),seen=new Set(items);
  let page:string|null=saved.at(-1)?.next??null;
  do {
    const result=await read(page);
    for (const issue of result.items) {
      if (seen.has(issue.id) && !repeats) throw new SourceFailure('incomplete-search');
      seen.add(issue.id);
      if (issue.availability==='available') items.add(issue.id);
    }
    if (result.problems?.length) throw new SourceFailure('incomplete-search');
    page=result.next;
    if (page!==null) {
      if (tokens.has(page)) throw new SourceFailure('invalid-cursor');
      tokens.add(page);
    }
    await progress?.save(result.items.flatMap(issue=>issue.availability==='available'?[issue.id]:[]),page,result.watermark);
  } while (page!==null);
  return items;
}

export async function checkCutover(client:PoolClient,siteId:string,remote:Set<string>) {
  const {rows:[result]}=await client.query<{transferred:number;matched:number}>(`SELECT count(*)::int AS transferred,
    count(*) FILTER(WHERE b.remote_id=ANY($2))::int AS matched
    FROM peer_sync_bindings b JOIN peer_project_issue_versions v ON v.binding_id=b.id
    WHERE b.site_id=$1 AND b.remote_id IS NOT NULL AND b.state<>'remote-unavailable'`,[siteId,[...remote]]);
  if (result!.matched!==remote.size || result!.transferred!==remote.size)
    throw new ApiError(409,'PROJECT_CUTOVER_MISMATCH','Source and transferred issue inventories differ. Resume synchronization and try again.',
      {source:remote.size,transferred:result!.transferred});
}

// Details that wait for recovery never hold a connection, unless Taskcup itself could not store them. They only count where the user is told what was left unread.
export async function cutoverPending(client:PoolClient,siteIds:string[],force=false,includeRecovery=false) {
  const total:ProjectSyncPending={relations:0,files:0,details:0,history:0};
  const bySite=new Map<string,ProjectSyncPending>();
  if (siteIds.length) {
    const {rows}=await client.query<ProjectSyncPending & {id:string}>(`SELECT site.id,queues.*
      FROM unnest($1::uuid[]) site(id) CROSS JOIN LATERAL (
        WITH details AS (
          SELECT binding_id,kind FROM peer_project_detail_pages WHERE site_id=site.id
          UNION SELECT binding_id,kind FROM peer_project_detail_retries WHERE site_id=site.id AND retry_at<'infinity'
          UNION SELECT binding_id,kind FROM peer_project_recovery_pages WHERE ($2 OR unkept) AND site_id=site.id
        ) SELECT
          ((SELECT count(*) FROM peer_project_links WHERE site_id=site.id AND (NOT applied OR withdrawing))
            +(SELECT count(*) FROM peer_project_waiting_children WHERE site_id=site.id)
            +(SELECT count(*) FROM peer_project_subtask_repairs r JOIN issues i ON i.id=r.issue_id
              JOIN peer_sites s ON s.id=site.id AND s.project_id=i.project_id))::int AS relations,
          count(*) FILTER(WHERE kind='attachment')::int AS files,
          (count(*) FILTER(WHERE kind<>'attachment')
            +(SELECT count(*) FROM peer_project_passes p JOIN peer_sites s ON s.id=p.site_id WHERE $2 AND p.site_id=site.id AND p.snapshot_completed
              AND p.state<>'disconnected' AND ${detailsMayMiss})
            +(SELECT count(*) FROM peer_project_documents WHERE site_id=site.id)
            +(SELECT count(*) FROM peer_project_missing_issues WHERE site_id=site.id)
            +(SELECT count(*) FROM peer_project_issue_retries WHERE site_id=site.id)
            +(SELECT count(*) FROM peer_project_issue_access a JOIN peer_sync_bindings b ON b.id=a.binding_id
              WHERE b.site_id=site.id AND a.releasing IS NOT NULL))::int AS details,
          coalesce((SELECT greatest(1,jsonb_array_length(issues)) FROM peer_project_history_reads WHERE site_id=site.id),0) AS history
        FROM details
      ) queues`,[siteIds,includeRecovery]);
    for (const {id,...counts} of rows) {
      if (!Object.values(counts).some(count=>count>0)) continue;
      bySite.set(id,counts);
      total.relations+=counts.relations;
      total.files+=counts.files;
      total.details+=counts.details;
      total.history+=counts.history;
    }
  }
  if (bySite.size && !force)
    throw new ApiError(409,'PROJECT_CUTOVER_PENDING','The transfer still has pending work.',total);
  return {bySite,total};
}

export async function recordForcedDisconnect(tx:Transaction,actor:Actor,projectId:string,siteId:string,pending:ProjectSyncPending) {
  await tx.client.query(`INSERT INTO peer_project_reports(site_id,remote_id,reason,pending_work)
    VALUES($1,gen_random_uuid()::text,'pending-at-disconnect',$2)`,[siteId,pending]);
  const counts=Object.entries(pending).map(([kind,count])=>kind+'='+count).join(', ');
  await appendAudit(tx.client,null,{...auditActor(actor),action:'peer-sync.manage',projectId,objectId:siteId,
    objectName:'Disconnected with pending work ('+counts+')',
    ip:auditContext.getStore()?.ip??null,userAgent:auditContext.getStore()?.userAgent??'other',
    details:auditContext.getStore()?.details??{method:'POST',route:'project-sync/control'}});
}
