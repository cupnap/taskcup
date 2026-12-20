import {canonicalJson} from '@taskcup/shared';
import {fingerprint} from './field-merge';
import {writeRecords} from './project-records';
import {reconcileProjectVisibility} from './project-visibility';
import type {Actor} from '@taskcup/shared';
import type {Transaction} from '../../core';
import {mergeImportedHistory,withdrawImportedHistory} from '../issues';
import type {ProjectDestination} from './project-batch';
import type {SourceEnvironment} from './project-environment';
import {clearSprintChanges,finishSprintChanges,invalidateSprintChanges,stageSprintChanges} from './project-environment-sprint-history';
import {matchPeople} from './project-people';
import {stageHistoryRows} from './project-history-values';
import {rejectedRecord,reportProblems} from './project-reports';
import {SourceFailure,type ProjectSource,type SourceHistoryPage,type SourceIssue,type SourceIssueIdentity,type SourceProject} from './project-source';
import type {PeerSyncStore} from './sync-store';

type Pass=ProjectDestination & {project:SourceProject;environment?:SourceEnvironment|null};
type HistoryTarget=ProjectDestination & {environment?:SourceEnvironment|null;sourceVersion?:number;configVersion?:number;actorId?:string};
type HistoryIdentity=SourceIssueIdentity & {revision?:string};
type Read={issues:HistoryIdentity[];cursor:string|null;idle_after:boolean};
type Commit=(apply:(tx:Transaction,actor:Actor)=>Promise<void>)=>Promise<void>;

export async function stageProjectHistory(tx:Transaction,target:HistoryTarget,items:SourceIssue[],idleAfter=false) {
  const source=new Map(items.map(item=>[item.id,item]));
  const context=fingerprint(canonicalJson([target.environment??null,target.mapping,target.sourceVersion??null,target.configVersion??null,target.actorId??null]));
  const rows=[...source.values()].filter(i=>i.availability==='available').map(({id,key,updated})=>({id,key,revision:fingerprint([context,key,updated])}));
  if (!rows.length) return;
  await tx.client.query(`INSERT INTO peer_project_history_reads(site_id,issues,idle_after) SELECT $1,jsonb_agg(x ORDER BY x.id),$3
    FROM jsonb_to_recordset($2::jsonb) x(id text,key text,revision text)
    JOIN peer_sync_bindings b ON b.site_id=$1 AND b.remote_id=x.id AND b.remote_key=x.key
    LEFT JOIN peer_project_issue_versions v ON v.binding_id=b.id
    WHERE b.state IN ('synced','field-conflict') AND
      (v.empty_history_revision IS DISTINCT FROM x.revision
       OR EXISTS(SELECT FROM peer_project_history_origins o WHERE o.binding_id=b.id))
    HAVING count(*)>0`,[target.siteId,JSON.stringify(rows),idleAfter]);
}

async function visibleIssues(store:PeerSyncStore,tx:Transaction,actor:Actor,target:ProjectDestination,ids:string[]) {
  const {rows}=await tx.client.query<{remote:string;issue:string}>(`SELECT b.remote_id AS remote,i.id AS issue
    FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id WHERE b.site_id=$1 AND b.remote_id=ANY($2)
    AND i.project_id=$3 AND i.security_level_id IS NULL AND i.deleted_at IS NULL AND i.archived_at IS NULL
    AND b.state IN ('synced','field-conflict') ORDER BY i.id FOR SHARE OF b,i`,[target.siteId,ids,target.projectId]);
  const editable=await store.access.can(actor,'issue.edit',{projectId:target.projectId,issueIds:rows.map(r=>r.issue)},tx.client,'write');
  const readable=await store.access.can(actor,'issue.view',{projectId:target.projectId,issueIds:[...editable]},tx.client,'read');
  return new Set(rows.filter(r=>readable.has(r.issue)).map(r=>r.remote));
}

async function publishHistory(tx:Transaction,target:ProjectDestination,ids:string[],writable:string[],sourceFields:SourceHistoryPage['visibleFields']) {
  const client=tx.client,site=target.siteId;
  // Recheck local field context, source field visibility and issue visibility for the
  // entire reading at publication. Earlier pages remain private until this transaction.
  await client.query(`DELETE FROM peer_project_history_stage s USING peer_sync_bindings b,issues i WHERE s.site_id=$1
    AND b.id=s.binding_id AND i.id=b.issue_id AND (NOT(b.remote_id=ANY($2)) OR
    ($3::jsonb IS NOT NULL AND NOT coalesce(($3::jsonb->b.remote_id) ? s.remote_field,false)) OR
    (s.field LIKE 'customFields.%' AND NOT EXISTS(SELECT FROM customfield_definitions d WHERE d.id=substr(s.field,14)::uuid
       AND customfield_visible(d,i.project_id,i.type_id))))`,[site,ids,sourceFields?JSON.stringify(sourceFields):null]);
  await withdrawImportedHistory(tx,`SELECT r.history_id FROM peer_sync_bindings b JOIN peer_project_history_origins r ON r.binding_id=b.id
    WHERE b.site_id=$1 AND b.remote_id=ANY($2) AND NOT EXISTS(SELECT FROM peer_project_history_stage s
      WHERE s.site_id=$1 AND s.history_id=r.history_id)`,[site,ids]);
  await mergeImportedHistory(tx,`SELECT s.history_id,b.issue_id,s.field,s.actor_id,s.external_author,s.happened_at,
    coalesce(s.before_value,'null'::jsonb),coalesce(s.after_value,'null'::jsonb),$2::uuid FROM peer_project_history_stage s
    JOIN peer_sync_bindings b ON b.id=s.binding_id WHERE s.site_id=$1 AND s.field<>'' AND b.remote_id=ANY($3)`,[site,target.projectId,writable]);
  await client.query(`INSERT INTO peer_project_history_origins(binding_id,history_id)
    SELECT s.binding_id,s.history_id FROM peer_project_history_stage s
    JOIN peer_sync_bindings b ON b.id=s.binding_id WHERE s.site_id=$1 AND s.field<>'' AND b.remote_id=ANY($2) ON CONFLICT DO NOTHING`,[site,writable]);
  if (sourceFields) await client.query(`DELETE FROM peer_project_sprint_changes c USING peer_sync_bindings b
    WHERE b.site_id=$1 AND b.remote_id=ANY($2) AND c.binding_id=b.id AND NOT coalesce(($3::jsonb->b.remote_id) ? c.field,false)`,
  [site,ids,JSON.stringify(sourceFields)]);
  await finishSprintChanges(tx,target,writable);
  if (sourceFields) await invalidateSprintChanges(tx,target,ids.filter(id=>!writable.includes(id) && !sourceFields[id]?.includes('sprint')));
}

export async function advanceProjectHistory(store:PeerSyncStore,target:Pass,source:ProjectSource,commit:Commit) {
  if (!source.history) return false;
  const {rows:[current]}=await store.db.pool.query<Read>('SELECT issues,cursor,idle_after FROM peer_project_history_reads WHERE site_id=$1',[target.siteId]);
  if (!current) return false;
  let page:SourceHistoryPage;
  const ids=current.issues.map(i=>i.id);
  let denied=false;
  try {
    page=await source.history(target.project,current.issues,current.cursor,target.environment??{});
    if (page.next!==null && page.next===current.cursor) throw new SourceFailure('invalid-cursor');
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    if (error.reason==='invalid-cursor' && current.cursor!==null) {
      await commit(async tx=>{
        await tx.client.query('DELETE FROM peer_project_history_stage WHERE site_id=$1',[target.siteId]);
        await tx.client.query('UPDATE peer_project_history_reads SET cursor=NULL WHERE site_id=$1',[target.siteId]);
        await release(tx,target.siteId);
      });
      return true;
    }
    if (error.reason!=='unavailable') throw error;
    page={items:[],next:null,visibleFields:{}};
    denied=true;
  }
  await commit(async(tx,actor)=>{
    const hidden=new Set(page.restrictedIssues??[]);
    const unknown=denied?ids:page.unconfirmedIssues??[];
    if (hidden.size) {
      await reconcileProjectVisibility(tx,target,current.issues.filter(i=>hidden.has(i.id)).map(i=>({...i,availability:'restricted'})));
      await tx.client.query("UPDATE peer_sync_bindings SET state='remote-unavailable' WHERE site_id=$1 AND remote_id=ANY($2)",
        [target.siteId,[...hidden]]);
    }
    if (unknown.length) await tx.client.query(`INSERT INTO peer_project_missing_issues(site_id,binding_id)
      SELECT site_id,id FROM peer_sync_bindings WHERE site_id=$1 AND remote_id=ANY($2) ON CONFLICT DO NOTHING`,[target.siteId,unknown]);
    const verified=ids.filter(id=>!hidden.has(id) && !unknown.includes(id));
    const allowed=await visibleIssues(store,tx,actor,target,verified);
    const requested=new Set(ids);
    const entries=page.items.filter(e=>requested.has(e.issueId)).map(e=>({...e,changes:e.changes.filter(c=>
      !page.visibleFields || page.visibleFields[e.issueId]?.includes(c.field))}));
    if (current.cursor===null) await clearSprintChanges(tx,target,verified);
    await matchPeople(tx,store.access,actor,target,entries.map(entry=>entry.author));
    await writeRecords(tx,entries,async group=>{
      await stageHistoryRows(tx,target,group,allowed);
      await stageSprintChanges(tx,target,group.filter(e=>allowed.has(e.issueId)));
      return group.length;
    },(row,error)=>reportProblems(tx,target.siteId,[
      {...rejectedRecord(row.id,error,JSON.stringify([row.issueId,'history',row.id])),issueId:row.issueId},
    ]));
    await reportProblems(tx,target.siteId,page.problems??[]);
    if (page.next===null) {
      await publishHistory(tx,target,verified,[...allowed],page.visibleFields);
      // Only a completed, empty read can be reused. Imported history keeps its periodic source visibility check.
      if (current.cursor===null && !page.items.length && allowed.size) {
        const empty=current.issues.filter(issue=>issue.revision && allowed.has(issue.id));
        await tx.client.query(`UPDATE peer_project_issue_versions v SET empty_history_revision=x.revision
          FROM jsonb_to_recordset($2::jsonb) x(id text,revision text) JOIN peer_sync_bindings b ON b.site_id=$1 AND b.remote_id=x.id
          WHERE v.binding_id=b.id AND v.empty_history_revision IS DISTINCT FROM x.revision`,[target.siteId,JSON.stringify(empty)]);
      }
      await tx.client.query('DELETE FROM peer_project_history_reads WHERE site_id=$1',[target.siteId]);
    } else await tx.client.query('UPDATE peer_project_history_reads SET cursor=$2 WHERE site_id=$1',[target.siteId,page.next]);
    if (denied) await reportProblems(tx,target.siteId,ids.map(id=>({id,reason:'unavailable'})));
    await release(tx,target.siteId,page.next===null && current.idle_after);
  });
  return true;
}

async function release(tx:Transaction,site:string,idle=false) {
  await tx.client.query(`UPDATE peer_project_passes SET ready_at=least(next_audience_at,clock_timestamp()+CASE WHEN $2 AND NOT checkpoint ? 'refreshed'
    AND (recovery_until IS NULL OR recovery_until<=clock_timestamp())
    AND NOT EXISTS(SELECT FROM peer_project_detail_pages WHERE site_id=$1) AND NOT EXISTS(SELECT FROM peer_project_documents WHERE site_id=$1)
    THEN interval '30 seconds' ELSE interval '0' END),lease=NULL,lease_until=NULL,failures=0,last_problem=NULL WHERE site_id=$1`,[site,idle]);
}
