import type {ProjectWrite} from './project-events';
import type {Actor} from '@taskcup/shared';
import type {Transaction} from '../../core';
import type {ProjectBatch,ProjectDestination} from './project-batch';
import {exchangeVerifiedKeys} from './project-key-exchanges';
import type {PeerSyncStore} from './sync-store';
import {stageProjectHistory} from './project-history';
import {readQueuedIssue} from './project-issue-reading';
import {writeRecords} from './project-records';
import {queueRepeatedReads} from './project-placements';
import {rejectedRecord,reportProblems} from './project-reports';
import {snapshotMembers} from './project-snapshot';
import {SourceFailure,type ProjectSource,type SourceIssue,type SourceIssueIdentity,type SourceProject,type SourceRenderContext} from './project-source';

type Commit=(apply:(tx:ProjectWrite,actor:Actor)=>Promise<void>)=>Promise<void>;
type Target=ProjectDestination & {project:SourceProject};

// Keep only identities in the queue. Content and visibility are read together on retry.
// Records queued again for their placement keep their rounds.
export async function rememberKeyConflicts(tx:Transaction,siteId:string,source:SourceIssue[],blocked:SourceIssueIdentity[],released:string[],
  requeued:readonly string[]=[]) {
  if (blocked.length) await tx.client.query(`INSERT INTO peer_project_issue_retries(site_id,remote_id,remote_key)
    SELECT $1,id,key FROM jsonb_to_recordset($2::jsonb) i(id text,key text)
    ON CONFLICT(site_id,remote_id) DO UPDATE SET remote_key=excluded.remote_key,ready=true
    WHERE peer_project_issue_retries.remote_key<>excluded.remote_key`,[siteId,JSON.stringify(blocked.map(({id,key})=>({id,key})))]);
  if (released.length) await tx.client.query(`UPDATE peer_project_issue_retries SET ready=true
    WHERE site_id=$1 AND NOT ready AND remote_key=ANY($2)`,[siteId,released]);
  const waiting=new Set([...blocked.map(issue=>issue.id),...requeued]);
  const resolved=source.filter(issue=>!waiting.has(issue.id)).map(issue=>issue.id);
  if (resolved.length) await tx.client.query('DELETE FROM peer_project_issue_retries WHERE site_id=$1 AND remote_id=ANY($2)',[siteId,resolved]);
}

// Issues whose source answered only in part: what is missing keeps its values until a later read brings it.
export async function queueUnreadIssues(tx:Transaction,siteId:string,source:SourceIssue[]) {
  const issues=source.flatMap(issue=>issue.availability==='available' && issue.environment?.reread?[{id:issue.id,key:issue.key}]:[]);
  await queueRepeatedReads(tx,siteId,issues);
  return issues.map(issue=>issue.id);
}

export async function retryMissingSnapshotMembers(tx:Transaction,siteId:string) {
  // Restricted records are intentionally absent; children already have a durable parent queue.
  await tx.client.query(`WITH members AS (${snapshotMembers})
    INSERT INTO peer_project_issue_retries(site_id,remote_id,remote_key)
    SELECT DISTINCT $1,m.remote_id,coalesce(info.key,m.remote_id) FROM members m
    LEFT JOIN LATERAL (SELECT max(r.remote_issue_key) AS key FROM peer_project_reports r
      WHERE r.site_id=$1 AND r.remote_id=m.remote_id) info ON true
    WHERE NOT EXISTS(SELECT FROM peer_sync_bindings b JOIN peer_project_issue_versions v ON v.binding_id=b.id
        WHERE b.site_id=$1 AND b.remote_id=m.remote_id)
      AND NOT EXISTS(SELECT FROM peer_project_waiting_children w WHERE w.site_id=$1 AND w.remote_id=m.remote_id)
      AND NOT EXISTS(SELECT FROM peer_project_reports r WHERE r.site_id=$1 AND r.remote_id=m.remote_id
        AND r.reason IN ('restricted','unknown-access','unavailable'))
    ON CONFLICT(site_id,remote_id) DO UPDATE SET ready=true WHERE NOT peer_project_issue_retries.ready`,[siteId]);
}

async function readCurrent(source:ProjectSource,project:SourceProject,issues:SourceIssueIdentity[],context:SourceRenderContext) {
  if (source.readIssues) {
    const result:SourceIssue[]=[];
    for (let offset=0;offset<issues.length;offset+=100) {
      const slice=issues.slice(offset,offset+100);
      const page=await source.readIssues(project,slice,context);
      if (!page) break;
      const expected=new Set(slice.map(issue=>issue.id));
      result.push(...page.filter(issue=>expected.has(issue.id)));
      if (offset+100>=issues.length) return result;
    }
  }
  if (source.readIssue) {
    const result:SourceIssue[]=[];
    for (const issue of issues) {
      const current=await readQueuedIssue(source,project,issue,context);
      if (current) result.push(current);
    }
    return result;
  }
  const ids=new Set(issues.map(issue=>issue.id)),found=new Map<string,SourceIssue>(),visited=new Set<string>();
  let page:string|null=null,watermark:string|null=null;
  do {
    const result=await source.issues(project,{page,watermark},context);
    for (const issue of result.items) if (ids.has(issue.id)) found.set(issue.id,issue);
    page=result.next;
    watermark=result.watermark;
    if (page!==null) {
      if (visited.has(page)) throw new SourceFailure('invalid-cursor');
      visited.add(page);
    }
  } while (page!==null);
  return [...found.values()];
}

export async function advanceIssueRetries(store:PeerSyncStore,batch:ProjectBatch,job:Target,source:ProjectSource,context:SourceRenderContext,commit:Commit) {
  const db=store.db;
  // A cycle can cross the queue page boundary. Follow its occupied keys before verifying current owners.
  const {rows}=await db.pool.query<SourceIssueIdentity & {owner:string|null;selected:boolean}>(`WITH RECURSIVE seeds AS MATERIALIZED (
      SELECT remote_id,remote_key FROM peer_project_issue_retries WHERE site_id=$1 AND ready AND ready_at<=clock_timestamp() ORDER BY remote_id LIMIT 50),
    dependencies(id,key,owner) AS (
      SELECT s.remote_id,s.remote_key,b.remote_id FROM seeds s LEFT JOIN peer_sync_bindings b ON b.site_id=$1 AND b.remote_key=s.remote_key
      UNION
      SELECT q.remote_id,q.remote_key,b.remote_id FROM dependencies d JOIN peer_project_issue_retries q ON q.site_id=$1 AND q.remote_id=d.owner
      LEFT JOIN peer_sync_bindings b ON b.site_id=$1 AND b.remote_key=q.remote_key)
    SELECT d.*,s.remote_id IS NOT NULL AS selected FROM dependencies d LEFT JOIN seeds s ON s.remote_id=d.id`,[job.siteId]);
  if (!rows.length) return false;
  const requested=new Map(rows.map(row=>[row.id,{id:row.id,key:row.key}]));
  for (const row of rows) if (row.owner && !requested.has(row.owner)) requested.set(row.owner,{id:row.owner,key:row.key});
  const selected=rows.filter(row=>row.selected),ids=selected.map(row=>row.id);
  const pageIds=new Set([...ids,...selected.flatMap(row=>row.owner?[row.owner]:[])]);
  const verified=(await readCurrent(source,job.project,[...requested.values()],{...context,repeated:true})).filter(issue=>requested.has(issue.id));
  const current=verified.filter(issue=>pageIds.has(issue.id)),seen=new Set(current.map(issue=>issue.id));
  await commit(async(tx,actor)=>{
    await tx.client.query('UPDATE peer_project_issue_retries SET ready=false WHERE site_id=$1 AND remote_id=ANY($2)',[job.siteId,ids]);
    if (rows.some(row=>row.owner && row.owner!==row.id)) await exchangeVerifiedKeys(tx,store,actor,job,verified);
    const missing=selected.filter(row=>!seen.has(row.id));
    await reportProblems(tx,job.siteId,missing.map(({id,key})=>({id,reason:'unconfirmed-absence',issueId:id,issueKey:key})));
    // An inconclusive read leaves the contender waiting for its current owner to release the key.
    const finished=missing.filter(row=>!row.owner || row.owner===row.id).map(row=>row.id);
    if (finished.length) await tx.client.query('DELETE FROM peer_project_issue_retries WHERE site_id=$1 AND remote_id=ANY($2)',[job.siteId,finished]);
    const count=await writeRecords(tx,current,
      group=>batch.write(tx,actor,job,group),async(row,error)=>{
        await reportProblems(tx,job.siteId,[{...rejectedRecord(row.id,error),issueId:row.id,issueKey:row.key}]);
        await tx.client.query('DELETE FROM peer_project_issue_retries WHERE site_id=$1 AND remote_id=$2',[job.siteId,row.id]);
      });
    if (source.history) await stageProjectHistory(tx,job,current);
    await tx.client.query(`UPDATE peer_project_passes SET processed=processed+$2,ready_at=clock_timestamp(),lease=NULL,lease_until=NULL
      WHERE site_id=$1`,[job.siteId,count]);
  });
  return true;
}
