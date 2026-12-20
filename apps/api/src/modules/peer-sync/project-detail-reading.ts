import {withheld} from './project-direction';
import {readQueuedIssue} from './project-issue-reading';
import {SourceFailure} from './project-source';
import type {Database,Transaction} from '../../core';
import type {SourceItem,SourceRenderContext,ProjectSource,SourceProject} from './project-source';
import type {ProjectReceipt} from './project-item-changes';
import {confirmedMissing} from './project-audience';
import {everyKind} from './project-detail-queue';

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

type Receipt=ProjectReceipt & {comments:string[]};
type Missing={pending:ProjectReceipt[];missing:Set<string>;more:boolean;next?:string;postponed?:boolean};

// The list of shown files takes several turns, and a file can be back by its end. Each one is looked for again in the turn that removes
// it. A look the source refuses gets a turn of its own; refused there too, the file stays until the next reading of the files.
async function missingFiles(detail:Detail,source:ProjectSource,project:SourceProject,pending:Receipt[],rest:boolean):Promise<Missing> {
  const {ids,page,done}=await source.shownFiles!(project,detail,detail.cursor),shown=new Set(ids),missing=new Set<string>();
  if (!done) return {pending:[],missing,more:true,next:page};
  const absent=pending.filter(row=>!shown.has(row.remote_id));
  const gone=absent.length?await source.goneFiles!(project,detail,page,absent.map(({remote_id:id,comments})=>({id,comments}))):new Map<string,boolean>();
  for (const [id,left] of gone) if (left) missing.add(id);
  const unanswered=new Set(absent.map(row=>row.remote_id).filter(id=>!gone.has(id)));
  if (unanswered.size && (gone.size || page!==detail.cursor))
    return {pending:pending.filter(row=>!unanswered.has(row.remote_id)),missing,more:true,next:page};
  return {pending,missing,more:rest,...rest&&{next:page},...unanswered.size&&{postponed:true}};
}

export async function missingReceipts(db:Database,detail:Detail,source:ProjectSource,project:SourceProject,context:SourceRenderContext):Promise<Missing> {
  const {rows}=await db.pool.query<Receipt>(`SELECT remote_id,local_id,project_hash,project_version,public_comment_ids AS comments FROM peer_sync_items
    WHERE binding_id=$1 AND kind=$2 AND origin='remote' AND project_reading_id IS DISTINCT FROM $3
    ORDER BY remote_id LIMIT 51`,[detail.binding,detail.kind,detail.reading]);
  const pending=rows.slice(0,50);
  if (detail.kind==='attachment' && source.shownFiles) return missingFiles(detail,source,project,pending,rows.length>50);
  const missing=await confirmedMissing(source,project,detail,detail.kind,pending.map(i=>i.remote_id),context);
  if (missing.size && source.readIssue) {
    const current=await readQueuedIssue(source,project,detail,context);
    if (!current) missing.clear();
    else if (current.availability!=='available') throw new SourceFailure('unavailable');
  }
  return {pending,missing,more:rows.length>50};
}

// The live queue retries an entire reading. Recovery retains its page cursor and
// reading ID so a refusal late in a discussion never replays the earlier pages.
export async function retryDetail(tx:Transaction,site:string,detail:{binding:string;kind:Detail['kind']|'issue'},blocked=false) {
  await tx.client.query(`INSERT INTO peer_project_detail_retries(binding_id,kind,site_id,retry_at)
    SELECT $1,unnest($2::text[]),$3,CASE WHEN $4 THEN 'infinity'::timestamptz ELSE clock_timestamp()+interval '30 seconds' END
    ON CONFLICT DO NOTHING`,[detail.binding,detail.kind==='issue'?everyKind:[detail.kind],site,blocked]);
}

export async function resumeDetailRetries(db:Database,site:string) {
  await db.pool.query(`WITH due AS (SELECT r.* FROM peer_project_detail_retries r WHERE r.site_id=$1
      AND (r.retry_at<=statement_timestamp() OR r.retry_at='infinity' AND EXISTS(
        SELECT FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id
        WHERE b.id=r.binding_id AND NOT ${withheld} AND b.state<>'remote-unavailable'))
      AND NOT EXISTS(SELECT FROM peer_project_detail_pages d WHERE d.binding_id=r.binding_id AND d.kind=r.kind)
      ORDER BY retry_at LIMIT 50 FOR UPDATE SKIP LOCKED),
    queued AS (INSERT INTO peer_project_detail_pages(binding_id,kind,site_id) SELECT binding_id,kind,site_id FROM due
      ON CONFLICT DO NOTHING RETURNING binding_id,kind)
    DELETE FROM peer_project_detail_retries r USING queued q WHERE r.binding_id=q.binding_id AND r.kind=q.kind`,[site]);
}
