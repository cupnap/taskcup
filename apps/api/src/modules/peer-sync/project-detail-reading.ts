import {readQueuedIssue} from './project-issue-reading';
import {SourceFailure} from './project-source';
import type {Database,Transaction} from '../../core';
import type {SourceItem,SourceRenderContext,ProjectSource,SourceProject} from './project-source';
import type {ProjectReceipt} from './project-item-changes';
import {confirmedMissing} from './project-audience';

export type Detail={binding:string;reading:string;withdrawing:boolean;kind:SourceItem['kind'];cursor:string|null;id:string;key:string;localKey:string;issueId:string};
export async function fileContext(db:Database,detail:Pick<Detail,'binding'|'kind'>,context:SourceRenderContext) {
  if (detail.kind!=='attachment') return context;
  const {rows}=await db.pool.query<{id:string;approved:boolean;held:boolean;owned:boolean;reference:string|null}>(`SELECT r.remote_id AS id,false AS approved,
    a.held_issue_id IS NOT NULL AS held,cardinality(r.public_comment_ids)>0 AS owned,r.document_reference AS reference FROM peer_sync_items r JOIN issue_attachments a ON a.id=r.local_id
    WHERE r.binding_id=$1 AND r.kind='attachment' AND r.project_hash IS NOT NULL
    UNION ALL SELECT remote_id,true,false,false,NULL FROM peer_project_attachment_access WHERE binding_id=$1 AND approved`,[detail.binding]);
  return {...context,ownedFileReferences:new Map(rows.filter(r=>r.owned).map(r=>[r.id,r.reference])),
    heldFiles:new Set(rows.filter(r=>r.held).map(r=>r.id)),knownFiles:new Set(rows.map(r=>r.id)),approvedFiles:new Set(rows.filter(r=>r.approved).map(r=>r.id))};
}

export async function missingReceipts(db:Database,detail:Detail,source:ProjectSource,project:SourceProject,context:SourceRenderContext) {
  const {rows}=await db.pool.query<ProjectReceipt>(`SELECT remote_id,local_id,project_hash,project_version FROM peer_sync_items
    WHERE binding_id=$1 AND kind=$2 AND origin='remote' AND project_reading_id IS DISTINCT FROM $3
    ORDER BY remote_id LIMIT 51`,[detail.binding,detail.kind,detail.reading]);
  const pending=rows.slice(0,50);
  const missing=await confirmedMissing(source,project,detail,detail.kind,pending.map(i=>i.remote_id),context);
  if (missing.size && source.readIssue) {
    const current=await readQueuedIssue(source,project,detail,context);
    if (!current) missing.clear();
    else if (current.availability!=='available') throw new SourceFailure('unavailable');
  }
  return {pending,missing,more:rows.length>50};
}

export async function retryDetail(tx:Transaction,site:string,detail:Detail) {
  await tx.client.query(`INSERT INTO peer_project_detail_retries(binding_id,kind,site_id,retry_at)
    VALUES($1,$2,$3,clock_timestamp()+interval '30 seconds') ON CONFLICT DO NOTHING`,[detail.binding,detail.kind,site]);
}

export async function resumeDetailRetries(db:Database,site:string) {
  await db.pool.query(`WITH due AS (SELECT * FROM peer_project_detail_retries r WHERE site_id=$1 AND retry_at<=statement_timestamp()
      AND NOT EXISTS(SELECT FROM peer_project_detail_pages d WHERE d.binding_id=r.binding_id AND d.kind=r.kind)
      ORDER BY retry_at LIMIT 50 FOR UPDATE SKIP LOCKED),
    queued AS (INSERT INTO peer_project_detail_pages(binding_id,kind,site_id) SELECT binding_id,kind,site_id FROM due
      ON CONFLICT DO NOTHING RETURNING binding_id,kind)
    DELETE FROM peer_project_detail_retries r USING queued q WHERE r.binding_id=q.binding_id AND r.kind=q.kind`,[site]);
}
