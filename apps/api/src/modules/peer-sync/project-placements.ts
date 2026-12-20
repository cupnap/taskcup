import type {Actor} from '@taskcup/shared';
import {ApiError,type Transaction} from '../../core';
import type {Issues} from '../issues';
import {projectLocalHash,projectRemainderHash} from './project-direction';
import {planPlacements,type PlacementNode} from './placement-plan';
import {rejectedRecord} from './project-reports';

// An issue update whose type and parent follow the source; without its placement it writes every other field.
export type PlacedWrite={issueId:string;typeId?:string;parentId?:string|null;write:(placed:boolean)=>Promise<void>};
export type PlacementOutcome={deferred:Set<string>;refused:Set<string>;reread:{id:string;key:string}[]};

// A stored source fingerprint that never matches, so the next read of the record writes its placement again.
export const pendingPlacement='placement-pending';

const level='coalesce(t.hierarchy_level,CASE WHEN t.subtask THEN -1 WHEN t.epic THEN 1 ELSE 0 END)';

async function currentTree(tx:Transaction,siteId:string,ids:string[],parents:string[],absent:readonly string[]) {
  // A record the source no longer returns (gone in this batch, or missing from its last read) cannot be read again to move
  // out of the way until a later read writes it, which clears its report.
  const {rows}=await tx.client.query<{id:string;parent:string|null;level:number;bound:boolean;clean:boolean}>(`WITH nodes AS (
      SELECT i.id FROM issues i WHERE i.id=ANY($2::uuid[]) OR i.id=ANY($3::uuid[])
      UNION SELECT c.id FROM issues c WHERE c.parent_id=ANY($2::uuid[]))
    SELECT i.id,i.parent_id AS parent,${level} AS level,
      b.id IS NOT NULL AND b.state<>'remote-unavailable' AND (b.remote_id IS NULL OR b.remote_id<>ALL($4::text[]) AND NOT EXISTS(
        SELECT FROM peer_project_reports r WHERE r.site_id=$1 AND r.remote_id=b.remote_id AND r.reason='unconfirmed-absence')) AS bound,
      coalesce(v.local_hash=${projectLocalHash},false) AS clean FROM nodes n
    JOIN issues i ON i.id=n.id JOIN issue_types t ON t.id=i.type_id
    LEFT JOIN peer_sync_bindings b ON b.site_id=$1 AND b.issue_id=i.id LEFT JOIN peer_project_issue_versions v ON v.binding_id=b.id
    WHERE i.deleted_at IS NULL`,[siteId,ids,parents,absent]);
  return rows;
}

// Moves the destination hierarchy to the source's in steps it accepts. What cannot be placed now keeps its place,
// and the records involved are read again together. Absent: source records this batch found gone.
export async function applyPlacements(tx:Transaction,actor:Actor,issues:Issues,target:{siteId:string;projectId:string},writes:PlacedWrite[],
  delivered:ReadonlySet<string>,absent:readonly string[]):Promise<PlacementOutcome> {
  if (!writes.length) return {deferred:new Set(),refused:new Set(),reread:[]};
  const byId=new Map(writes.map(write=>[write.issueId,write]));
  const rows=await currentTree(tx,target.siteId,[...byId.keys()],writes.flatMap(write=>write.parentId?[write.parentId]:[]),absent);
  const nodes=new Map<string,PlacementNode>(rows.map(row=>[row.id,{level:row.level,parent:row.parent}]));
  const bound=new Set(rows.filter(row=>row.bound).map(row=>row.id)),clean=new Set(rows.filter(row=>row.clean).map(row=>row.id));
  const typeIds=[...new Set(writes.flatMap(write=>write.typeId?[write.typeId]:[]))];
  const {rows:types}=typeIds.length?await tx.client.query<{id:string;level:number}>(`SELECT t.id,${level} AS level FROM issue_types t
    WHERE t.project_id=$1 AND t.id=ANY($2::uuid[])`,[target.projectId,typeIds]):{rows:[]};
  const typeLevels=new Map(types.map(type=>[type.id,type.level]));
  const plan=planPlacements(nodes,writes.map(write=>({id:write.issueId,parent:write.parentId,typeId:write.typeId,
    level:(write.typeId?typeLevels.get(write.typeId):undefined)??nodes.get(write.issueId)?.level??0})),id=>bound.has(id),id=>delivered.has(id));
  const moved=new Set<string>();
  for (const step of plan.steps) {
    if (step.final) await byId.get(step.id)!.write(true);
    else {
      await issues.update(actor,{id:step.id,projectId:target.projectId},{...step.typeId&&{typeId:step.typeId},parentId:step.parent??null},
        {omitDetails:true,lockPermissions:true});
      if (!byId.has(step.id)) moved.add(step.id);
    }
  }
  for (const id of plan.deferred) await byId.get(id)!.write(false);
  if (moved.size) {
    // The pass moved these records itself: their local copy stays clean, and their next read places them again.
    await tx.client.query(`UPDATE peer_project_issue_versions v SET remote_hash=$4,
      local_hash=CASE WHEN i.id=ANY($3::uuid[]) THEN ${projectLocalHash} ELSE v.local_hash END,
      local_remainder_hash=CASE WHEN i.id=ANY($3::uuid[]) THEN ${projectRemainderHash} ELSE v.local_remainder_hash END
      FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id WHERE b.site_id=$1 AND i.id=ANY($2::uuid[]) AND v.binding_id=b.id`,
    [target.siteId,[...moved],[...moved].filter(id=>clean.has(id)),pendingPlacement]);
  }
  const {rows:reread}=plan.reread.size?await tx.client.query<{id:string;key:string}>(`SELECT remote_id AS id,remote_key AS key
    FROM peer_sync_bindings WHERE site_id=$1 AND issue_id=ANY($2::uuid[]) AND remote_id IS NOT NULL`,[target.siteId,[...plan.reread]]):{rows:[]};
  return {deferred:plan.deferred,refused:plan.refused,reread};
}

const placementReads=5;

// Records whose placement or content could not be settled. Records read again together share their round: each round waits twice as long as the one before. After a few rounds
// they are read only once an hour, so the source re-delivering one of them does not start the rounds again; the batch that
// places a record removes it. Returns the records past their last round, for the caller to report.
export async function queueRepeatedReads(tx:Transaction,siteId:string,issues:{id:string;key:string}[]) {
  if (!issues.length) return new Set<string>();
  const {rows}=await tx.client.query<{id:string}>(`WITH incoming AS (SELECT id,key FROM jsonb_to_recordset($2::jsonb) i(id text,key text)),
    round AS (SELECT coalesce(max(q.attempts)+1,0) AS attempts FROM peer_project_issue_retries q JOIN incoming i ON i.id=q.remote_id WHERE q.site_id=$1),
    queued AS (INSERT INTO peer_project_issue_retries(site_id,remote_id,remote_key,attempts,ready_at)
      SELECT $1,i.id,i.key,least(r.attempts,$3),CASE WHEN r.attempts=0 THEN '-infinity'::timestamptz
        ELSE clock_timestamp()+CASE WHEN r.attempts>=$3 THEN 3600 ELSE power(2,r.attempts-1) END*interval '1 second' END
      FROM incoming i CROSS JOIN round r
      ON CONFLICT(site_id,remote_id) DO UPDATE SET ready=true,attempts=excluded.attempts,ready_at=excluded.ready_at
      RETURNING remote_id,attempts)
    SELECT remote_id AS id FROM queued WHERE attempts>=$3`,[siteId,JSON.stringify(issues),placementReads]);
  return new Set(rows.map(row=>row.id));
}

// Applies the updates of a batch. A record left off its place keeps a fingerprint that makes its next read write it again;
// one held by a local child the source does not know, or past its last round of reads, is reported. Returns the records
// queued to be read again.
export async function placeUpdates(tx:Transaction,actor:Actor,issues:Issues,target:{siteId:string;projectId:string},writes:PlacedWrite[],
  saved:{issueId:string;hash:string;issue:{id:string}}[],problems:{id:string;reason:string;warnings?:string[]}[],delivered:ReadonlySet<string>,
  absent:readonly string[]) {
  const placement=await applyPlacements(tx,actor,issues,target,writes,delivered,absent);
  for (const row of saved) {
    if (placement.deferred.has(row.issueId)) row.hash=pendingPlacement;
    if (placement.refused.has(row.issueId)) problems.push(rejectedRecord(row.issue.id,
      new ApiError(409,'ISSUE_HAS_INCOMPATIBLE_CHILDREN','Move the child issues before changing the issue type')));
  }
  const unresolved=await queueRepeatedReads(tx,target.siteId,placement.reread);
  for (const row of saved) if (unresolved.has(row.issue.id)) problems.push(rejectedRecord(row.issue.id,
    new ApiError(409,'PLACEMENT_UNRESOLVED','The source hierarchy of this record could not be placed')));
  return placement.reread;
}
