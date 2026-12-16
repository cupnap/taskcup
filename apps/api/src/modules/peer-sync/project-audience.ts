import type {ProjectWrite} from './project-events';
import {readQueuedIssue} from './project-issue-reading';
import {reconcileProjectVisibility} from './project-visibility';
import type {Actor} from '@taskcup/shared';
import type {Database} from '../../core';
import type {ProjectDestination} from './project-batch';
import type {ProjectItemChanges,ProjectReceipt} from './project-item-changes';
import {rejectedRecord,reportProblems} from './project-reports';
import {writeRecords} from './project-records';
import {SourceFailure,type ProjectSource,type SourceProject,type SourceRenderContext,type SourceIssueIdentity,type SourceItem} from './project-source';

type Row=ProjectReceipt & {binding:string;key:string;remoteKey:string;id:string;issueId:string};
type Pass=ProjectDestination & {project:SourceProject};
async function bulkAudience(source:ProjectSource,ids:string[]) {
  try {return await source.publicComments?.(ids);}
  catch (error) {
    if (error instanceof SourceFailure && ['invalid-response','unavailable'].includes(error.reason)) return undefined;
    throw error;
  }
}

export async function confirmedMissing(source:ProjectSource,project:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],
  ids:string[],context:SourceRenderContext,bulk=true) {
  const absent=new Set(ids);
  if (!ids.length) return absent;
  const visible=kind==='comment' && bulk?await bulkAudience(source,ids):undefined;
  if (visible) {
    for (const id of visible) absent.delete(id);
    return absent;
  }
  if (kind!=='attachment' && source.hiddenDetailIds) return source.hiddenDetailIds(project,issue,kind,ids);
  // An atomic single-page response confirms absence. With offsets, only an explicitly
  // returned restricted record is conclusive until the provider offers identity lookup.
  const seen=new Set<string>(),restricted=new Set<string>();
  let cursor:string|null=null;
  do {
    const page=await source.details(project,issue,kind,cursor,context);
    for (const item of page.items) {
      if (item.restricted) restricted.add(item.id);
      else absent.delete(item.id);
    }
    for (const problem of page.problems??[]) absent.delete(problem.id);
    if (cursor===null && page.next===null) return page.problems?.some(p=>/^row-\d+$/.test(p.id))?restricted:absent;
    if (page.next!==null && seen.has(page.next)) throw new SourceFailure('invalid-response');
    if (page.next!==null) seen.add(page.next);
    cursor=page.next;
  } while (cursor!==null);
  return restricted;
}

export async function auditProjectComments(db:Database,changes:ProjectItemChanges,pass:Pass,source:ProjectSource,context:SourceRenderContext,issueIds?:string[]) {
  const limit=source.publicComments?100:25;
  const {rows}=await db.pool.query<Row>(`SELECT r.remote_id,r.local_id,r.project_hash,r.project_version,b.id AS binding,
    b.remote_id AS id,b.remote_key AS "remoteKey",b.issue_id AS "issueId",concat(local.key,'-',i.number) AS key FROM peer_project_passes p
    JOIN peer_sync_bindings b ON b.site_id=p.site_id JOIN peer_sync_items r ON r.binding_id=b.id
    JOIN issues i ON i.id=b.issue_id JOIN projects local ON local.id=i.project_id
    WHERE p.site_id=$1 AND r.kind='comment' AND r.origin='remote' AND i.project_id=$3 AND NOT EXISTS(SELECT FROM peer_project_held_levels h WHERE h.issue_id=i.id)
      AND i.deleted_at IS NULL AND i.archived_at IS NULL
      AND ($4::text[] IS NULL OR b.remote_id=ANY($4))
      AND ($4 IS NOT NULL OR p.audience_binding IS NULL OR (b.id,r.remote_id)>(p.audience_binding,p.audience_item))
    ORDER BY b.id,r.remote_id LIMIT $2`,[pass.siteId,limit+1,pass.projectId,issueIds??null]);
  const batch=rows.slice(0,limit);
  const closed:Row[]=[],unavailable=new Map<string,Row>(),uncertain=new Map<string,Row>();
  const visible=batch.length?await bulkAudience(source,batch.map(r=>r.remote_id)):undefined;
  if (visible) {
    closed.push(...batch.filter(r=>!visible.has(r.remote_id)));
  } else {
    for (const binding of new Set(batch.map(r=>r.binding))) {
      const group=batch.filter(r=>r.binding===binding),row=group[0]!;
      const hidden=await confirmedMissing(source,pass.project,{id:row.id,key:row.remoteKey},'comment',group.map(r=>r.remote_id),context,false)
        .catch((error:unknown)=>{
          if (!(error instanceof SourceFailure) || error.retryAfterMs!==undefined || !['unavailable','invalid-response','retry'].includes(error.reason)) throw error;
          uncertain.set(row.binding,row);return new Set<string>();
        });
      closed.push(...group.filter(r=>hidden.has(r.remote_id)));
    }
  }
  if (source.readIssue) for (const [binding,row] of new Map([...closed,...uncertain.values()].map(row=>[row.binding,row]))) {
    const issue=await readQueuedIssue(source,pass.project,{id:row.id,key:row.remoteKey},context);
    if (!issue) uncertain.set(binding,row);
    else if (issue.availability!=='available') {unavailable.set(binding,row);uncertain.delete(binding);}
  }
  return {apply:async(tx:ProjectWrite,actor:Actor)=>{
    await reportProblems(tx,pass.siteId,[...uncertain.values()].map(row=>({id:row.id,reason:'unconfirmed-absence'})));
    if (unavailable.size) {
      await reconcileProjectVisibility(tx,pass,[...unavailable.values()].map(row=>({...row,availability:'unavailable'})));
      await tx.client.query("UPDATE peer_sync_bindings SET state='remote-unavailable' WHERE id=ANY($1)",[[...unavailable.keys()]]);
      await reportProblems(tx,pass.siteId,[...unavailable.values()].map(row=>({id:row.id,reason:'unavailable'})));
    }
    const changed=await writeRecords(tx,closed.filter(row=>!unavailable.has(row.binding) && !uncertain.has(row.binding)),async group=>{
      let withdrawn=0;
      for (const row of group) if (await changes.withdraw(tx,actor,{...row,projectId:pass.projectId},row,'comment')) withdrawn++;
      await tx.client.query(`INSERT INTO peer_project_detail_pages(site_id,binding_id,kind)
        SELECT DISTINCT $1::uuid,r.binding_id,'attachment' FROM peer_sync_items r WHERE r.binding_id=ANY($2) AND r.kind='attachment'
        AND r.origin='remote' ON CONFLICT DO NOTHING`,[pass.siteId,group.map(row=>row.binding)]);
      await reportProblems(tx,pass.siteId,group.map(row=>({id:JSON.stringify([row.id,'comment',row.remote_id]),reason:'restricted-comment'})));
      return withdrawn;
    },async(row,error)=>{
      await reconcileProjectVisibility(tx,pass,[{...row,availability:'restricted'}]);
      await reportProblems(tx,pass.siteId,[rejectedRecord(row.remote_id,error,row.id)]);
    });
    tx.recordChanges(changed);
    if (issueIds) return;
    const last=rows.length>limit?batch.at(-1):undefined;
    await tx.client.query(`UPDATE peer_project_passes SET audience_binding=$2,audience_item=$3,
      next_audience_at=clock_timestamp()+CASE WHEN $2::uuid IS NULL THEN interval '30 seconds' ELSE interval '0 seconds' END WHERE site_id=$1`,[pass.siteId,last?.binding??null,last?.remote_id??null]);
  }};
}
