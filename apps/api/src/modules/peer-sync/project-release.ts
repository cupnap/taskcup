import type {ProjectWrite} from './project-events';
import type {Actor} from '@taskcup/shared';
import type {Database} from '../../core';
import type {ProjectBatch,ProjectDestination} from './project-batch';
import {lacksFileAudience} from './project-file-audience';
import {fileContext} from './project-detail-reading';
import {readQueuedIssue} from './project-issue-reading';
import type {ProjectItemChanges,ProjectReceipt} from './project-item-changes';
import {reportProblems} from './project-reports';
import {SourceFailure,type ProjectSource,type SourceProject,type SourceItem,type SourceRenderContext} from './project-source';
import {applySourceLevels,reconcileProjectVisibility} from './project-visibility';

type Release={binding:string;generation:string;kept:boolean;id:string;key:string;issueId:string;localKey:string};
type Receipt=ProjectReceipt & {kind:SourceItem['kind']};
type Pass=ProjectDestination & {project:SourceProject};
type Commit=(apply:(tx:ProjectWrite,actor:Actor)=>Promise<void>)=>Promise<void>;

async function checkReceipts(source:ProjectSource,pass:Pass,issue:Release,receipts:Receipt[],context:SourceRenderContext) {
  const closed:(Receipt & {confirmedPrivate?:boolean})[]=[];
  for (const kind of ['comment','worklog','attachment'] as const) {
    const rows=receipts.filter(row=>row.kind===kind);
    if (!rows.length) continue;
    if (kind==='comment' && source.publicComments) {
      for (let start=0;start<rows.length;start+=50) {
        const batch=rows.slice(start,start+50);
        const visible=await source.publicComments(batch.map(row=>row.remote_id));
        closed.push(...batch.filter(row=>!visible.has(row.remote_id)));
      }
      continue;
    }
    const pending=new Map(rows.map(row=>[row.remote_id,row]));
    const seen=new Set<string>();
    let cursor:string|null=null;
    do {
      const page=await source.details(pass.project,issue,kind,cursor,context);
      if (page.problems?.length) throw new SourceFailure('retry');
      for (const item of page.items) {
        const receipt=pending.get(item.id);
        if (!receipt || item.kind!==kind) continue;
        if (item.restricted || lacksFileAudience(item,context)) {
          closed.push({...receipt,confirmedPrivate:item.kind==='attachment' && item.confirmedPrivate});
        }
        pending.delete(item.id);
      }
      cursor=page.next;
      if (cursor!==null) {
        if (seen.has(cursor)) throw new SourceFailure('invalid-response');
        seen.add(cursor);
      }
    } while (cursor!==null && pending.size);
    if (pending.size && seen.size) {
      const absent=kind!=='attachment' && await source.hiddenDetailIds?.(pass.project,issue,kind,[...pending.keys()]);
      if (!absent || [...pending.keys()].some(id=>!absent.has(id))) throw new SourceFailure('retry');
    }
    closed.push(...pending.values());
  }
  return closed;
}

const receiptSql=`SELECT kind,local_id,remote_id,project_hash,project_version FROM peer_sync_items
  WHERE binding_id=$1 AND origin='remote' ORDER BY kind,remote_id`;

export async function releaseProjectIssue(db:Database,changes:ProjectItemChanges,batch:ProjectBatch,pass:Pass,source:ProjectSource,
  context:SourceRenderContext,commit:Commit) {
  const {rows:[issue]}=await db.pool.query<Release>(`SELECT a.binding_id AS binding,a.releasing AS generation,a.kept_open AS kept,
    b.remote_id AS id,b.remote_key AS key,i.id AS "issueId",p.key||'-'||i.number AS "localKey"
    FROM peer_project_issue_access a JOIN peer_sync_bindings b ON b.id=a.binding_id JOIN issues i ON i.id=b.issue_id
    JOIN projects p ON p.id=i.project_id WHERE b.site_id=$1 AND i.project_id=$2 AND a.releasing IS NOT NULL
      AND (a.release_after IS NULL OR a.release_after<=now()) ORDER BY a.release_after NULLS FIRST,b.id LIMIT 1`,[pass.siteId,pass.projectId]);
  if (!issue) return false;
  const {rows:receipts}=await db.pool.query<Receipt>(receiptSql,[issue.binding]);
  let closed:Awaited<ReturnType<typeof checkReceipts>>|undefined;
  const current=await readQueuedIssue(source,pass.project,issue,context);
  let retryMs=30_000;
  if (!source.readIssue || current && (current.availability==='available' || issue.kept)) {
    try {closed=await checkReceipts(source,pass,issue,receipts,receipts.some(r=>r.kind==='attachment')
      ?await fileContext(db,{binding:issue.binding,kind:'attachment'},context):context);}
    catch (error) {
      if (!(error instanceof SourceFailure) || error.reason==='authorization') throw error;
      retryMs=Math.max(retryMs,error.retryAfterMs??0);
    }
  }
  await commit(async(tx,actor)=>{
    const row=await tx.client.query<{kept:boolean}>(`SELECT a.kept_open AS kept FROM peer_project_issue_access a
      JOIN peer_sync_bindings b ON b.id=a.binding_id JOIN issues i ON i.id=b.issue_id
      WHERE a.binding_id=$1 AND a.releasing=$2 AND b.site_id=$3 AND i.project_id=$4 AND i.id=$5 FOR UPDATE OF a,b,i`,
    [issue.binding,issue.generation,pass.siteId,pass.projectId,issue.issueId]);
    if (row.rowCount) {
      const set=(await tx.client.query<Receipt>(receiptSql+' FOR UPDATE',[issue.binding])).rows;
      if (current && current.availability!=='available' && !row.rows[0]!.kept) {
        await reconcileProjectVisibility(tx,pass,[current]);
      } else if (closed && JSON.stringify(set)===JSON.stringify(receipts)) {
        for (const receipt of closed) {
          const withdrawn=await changes.withdraw(tx,actor,{...issue,key:issue.localKey,projectId:pass.projectId},receipt,receipt.kind,undefined,!receipt.confirmedPrivate);
          if (withdrawn) tx.recordChanges(1);
        }
        await reportProblems(tx,pass.siteId,closed.map(r=>({id:JSON.stringify([issue.id,r.kind,r.remote_id]),reason:'restricted-'+r.kind})));
        await tx.client.query('UPDATE peer_project_issue_access SET releasing=NULL,release_after=NULL WHERE binding_id=$1',[issue.binding]);
        await applySourceLevels(tx,pass,[issue.issueId]);
        if (current?.availability==='available') await batch.write(tx,actor,pass,[current]);
        else if (!source.readIssue) await tx.client.query('UPDATE peer_project_passes SET next_snapshot_at=now() WHERE site_id=$1',[pass.siteId]);
      } else {
        await tx.client.query(`UPDATE peer_project_issue_access SET release_after=now()+$2*interval '1 millisecond'
          WHERE binding_id=$1`,[issue.binding,retryMs]);
      }
    }
    await tx.client.query('UPDATE peer_project_passes SET ready_at=now(),lease=NULL,lease_until=NULL WHERE site_id=$1',[pass.siteId]);
  });
  return true;
}
