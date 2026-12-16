import {randomUUID} from 'node:crypto';
import type {Transaction} from '../../core';
import type {EnvironmentDestination} from './project-environment-write';
import type {EnvironmentIssue,SourceHistory,SourceSprintMembership} from './project-environment';

type Interval=SourceSprintMembership & {remote:string};
type Fact={field:string;at:number;previous:string|null;following:string|null};
type Closed={remote:string;stop:number};
const fields=new Set(['sprint','status','estimate']);

export async function clearSprintChanges(tx:Transaction,target:EnvironmentDestination,ids:string[]) {
  if (!ids.length) return;
  await tx.client.query(`DELETE FROM peer_project_sprint_changes c USING peer_sync_bindings b
    WHERE b.site_id=$1 AND b.remote_id=ANY($2) AND c.binding_id=b.id`,[target.siteId,ids]);
}

export async function invalidateSprintChanges(tx:Transaction,target:EnvironmentDestination,ids:string[]) {
  await clearSprintChanges(tx,target,ids);
  await replaceIntervals(tx,target,ids,[]);
  await tx.client.query(`DELETE FROM peer_project_environment_values v USING peer_sync_bindings b
    WHERE v.binding_id=b.id AND b.site_id=$1 AND b.remote_id=ANY($2) AND v.kind='sprint-intervals'`,[target.siteId,ids]);
}

export async function stageSprintChanges(tx:Transaction,target:EnvironmentDestination,entries:SourceHistory[]) {
  const values=entries.flatMap(event=>event.changes.flatMap((change,index)=>{
    if (!fields.has(change.field)) return [];
    // Display strings may contain translated names or redacted values. Only
    // stable origin identifiers establish a sprint membership or status.
    const previous=change.field==='estimate'?change.from:change.fromId;
    const following=change.field==='estimate'?change.to:change.toId;
    if (previous===undefined || following===undefined) return [];
    return [{remote:event.issueId,event:event.id+'#'+index,field:change.field,at:event.created,previous,following}];
  }));
  if (!values.length) return;
  await tx.client.query(`INSERT INTO peer_project_sprint_changes(binding_id,event_id,field,happened_at,previous,following)
    SELECT b.id,x.event,x.field,x.at,x.previous,x.following FROM jsonb_to_recordset($2::jsonb)
      x(remote text,event text,field text,at timestamptz,previous text,following text)
    JOIN peer_sync_bindings b ON b.site_id=$1 AND b.remote_id=x.remote ON CONFLICT DO NOTHING`,[target.siteId,JSON.stringify(values)]);
}

function sprintSet(value:string|null) {
  if (!value) return new Set<string>();
  const items=value.split(',').map(s=>s.trim());
  return items.every(s=>/^[\w-]+$/u.test(s))?new Set(items):null;
}
function valueAt(facts:Fact[],field:string,at:number) {
  let known:string|null|undefined;
  for (const fact of facts) {
    if (fact.field!==field) continue;
    if (fact.at>at) return known===undefined || known===fact.previous?fact.previous:undefined;
    known=fact.following;
  }
  return known;
}
function points(value:string|null|undefined) {
  if (value==null || !value.trim()) return null;
  const n=Number(value);
  return Number.isFinite(n) && n>=0?n:null;
}

export function deriveSprintIntervals(facts:Fact[],catalog:ReadonlyMap<string,Closed & {start:number}>,statuses:ReadonlyMap<string,boolean>) {
  const result:SourceSprintMembership[]=[],open=new Map<string,number>();
  function close(id:string,entered:number,removed:number) {
    const sprint=catalog.get(id);
    if (!sprint || entered>sprint.stop) return;
    const end=Math.min(sprint.stop,removed);
    const status=valueAt(facts,'status',end);
    const done=status==null?undefined:statuses.get(status);
    if (done===undefined) return;
    result.push({sprintId:id,enteredAt:new Date(entered).toISOString(),leftAt:new Date(end).toISOString(),doneAtExit:done,
      startPoints:points(valueAt(facts,'estimate',Math.max(entered,sprint.start))),endPoints:points(valueAt(facts,'estimate',end)),
      outcome:removed<sprint.stop?'removed':done?'done_at_completion':'carried_over'});
  }
  let last:Set<string>|undefined;
  for (const fact of facts) {
    if (fact.field!=='sprint') continue;
    const before=sprintSet(fact.previous),after=sprintSet(fact.following);
    if (!before || !after || last && (last.size!==before.size || [...last].some(id=>!before.has(id)))) return [];
    for (const id of after) if (!before.has(id)) open.set(id,fact.at);
    for (const id of before) if (!after.has(id)) {
      const entered=open.get(id);
      if (entered!==undefined) close(id,entered,fact.at);
      open.delete(id);
    }
    last=after;
  }
  for (const [id,entered] of open) close(id,entered,Infinity);
  return result;
}

async function replaceIntervals(tx:Transaction,target:EnvironmentDestination,ids:string[],rows:Interval[]) {
  if (!ids.length) return;
  // The issuer's event identity and entry time distinguish repeated visits.
  const values=rows.filter(row=>Number.isFinite(Date.parse(row.enteredAt)) && Date.parse(row.leftAt)>=Date.parse(row.enteredAt));
  const {rows:existing}=await tx.client.query<{history:string;remote:string;sprintId:string;entered:Date}>(`
    SELECT origin.history_id AS history,b.remote_id AS remote,r.remote_id AS "sprintId",origin.entered_at AS entered
    FROM peer_sync_bindings b JOIN peer_project_sprint_intervals origin ON origin.binding_id=b.id
    JOIN peer_project_environment_refs r ON r.site_id=b.site_id AND r.kind='sprint' AND r.local_id=origin.sprint_id
    WHERE b.site_id=$1 AND b.remote_id=ANY($2)`,[target.siteId,ids]);
  const key=(remote:string,sprint:string,at:number)=>JSON.stringify([remote,sprint,at]);
  const prior=new Map(existing.map(row=>[key(row.remote,row.sprintId,row.entered.getTime()),row.history]));
  const unique=new Map(values.map(row=>[key(row.remote,row.sprintId,Date.parse(row.enteredAt)),row]));
  const saved=[...unique.values()].map(row=>{
    const ref=key(row.remote,row.sprintId,Date.parse(row.enteredAt)),history=prior.get(ref)??randomUUID();
    prior.delete(ref);
    return {...row,history};
  });
  if (prior.size) await tx.client.query('DELETE FROM board_sprint_history WHERE id=ANY($1) AND imported_interval',[[...prior.values()]]);
  if (!saved.length) return;
  await tx.client.query(`WITH input AS MATERIALIZED (
      SELECT x.*,b.issue_id,b.id AS binding,s.id AS sprint FROM jsonb_to_recordset($2::jsonb)
        x(remote text,"sprintId" text,history uuid,"enteredAt" timestamptz,"leftAt" timestamptz,"doneAtExit" boolean,
          "startPoints" float8,"endPoints" float8,outcome text)
      JOIN peer_sync_bindings b ON b.site_id=$1 AND b.remote_id=x.remote
      JOIN peer_project_environment_refs r ON r.site_id=$1 AND r.kind='sprint' AND r.remote_id=x."sprintId"
      JOIN board_sprints s ON s.id=r.local_id AND s.project_id=$3 AND s.status='completed' AND s.deleted_at IS NULL
      WHERE x."leftAt"<=s.completed_at
    ), written AS (
      INSERT INTO board_sprint_history(id,project_id,sprint_id,issue_id,entered_at,left_at,start_points,end_points,done_at_exit,exit_outcome,imported_interval)
      SELECT history,$3,sprint,issue_id,"enteredAt","leftAt","startPoints","endPoints","doneAtExit",outcome,true FROM input
      ON CONFLICT(id) DO UPDATE SET left_at=excluded.left_at,start_points=excluded.start_points,end_points=excluded.end_points,
        done_at_exit=excluded.done_at_exit,exit_outcome=excluded.exit_outcome
      WHERE (board_sprint_history.left_at,board_sprint_history.start_points,board_sprint_history.end_points,board_sprint_history.done_at_exit,board_sprint_history.exit_outcome)
        IS DISTINCT FROM (excluded.left_at,excluded.start_points,excluded.end_points,excluded.done_at_exit,excluded.exit_outcome)
      RETURNING id
    ) INSERT INTO peer_project_sprint_intervals(binding_id,sprint_id,entered_at,history_id)
      SELECT binding,sprint,"enteredAt",history FROM input JOIN written ON written.id=input.history ON CONFLICT DO NOTHING`,
    [target.siteId,JSON.stringify(saved),target.projectId]);
}

export async function writeSprintIntervals(tx:Transaction,target:EnvironmentDestination,issues:EnvironmentIssue[]) {
  const supplied=issues.filter(row=>row.issue.environment?.sprintMemberships!==undefined);
  if (!supplied.length) return;
  await tx.client.query(`INSERT INTO peer_project_environment_values(binding_id,kind,baseline)
    SELECT b.id,'sprint-intervals','true'::jsonb FROM peer_sync_bindings b WHERE b.site_id=$1 AND b.remote_id=ANY($2) ON CONFLICT DO NOTHING`,
    [target.siteId,supplied.map(row=>row.issue.id)]);
  await replaceIntervals(tx,target,supplied.map(row=>row.issue.id),supplied.flatMap(({issue})=>
    issue.environment!.sprintMemberships!.map(interval=>({...interval,remote:issue.id}))));
}

export async function finishSprintChanges(tx:Transaction,target:EnvironmentDestination,ids:string[]) {
  const {rows:sprints}=await tx.client.query<Closed & {start:number}>(`SELECT r.remote_id AS remote,
    extract(epoch FROM s.completed_at)::float8*1000 AS stop,extract(epoch FROM s.started_at)::float8*1000 AS start
    FROM peer_project_environment_refs r JOIN board_sprints s ON s.id=r.local_id
    WHERE r.site_id=$1 AND r.kind='sprint' AND s.status='completed' AND s.deleted_at IS NULL`,[target.siteId]);
  if (!sprints.length || !ids.length) return;
  const {rows:eligible}=await tx.client.query<{remote:string}>(`SELECT b.remote_id AS remote FROM peer_sync_bindings b
    WHERE b.site_id=$1 AND b.remote_id=ANY($2) AND NOT EXISTS (SELECT FROM peer_project_environment_values v
    WHERE v.binding_id=b.id AND v.kind='sprint-intervals')`,[target.siteId,ids]);
  const derivedIds=eligible.map(row=>row.remote);
  if (!derivedIds.length) return;
  const catalog=new Map(sprints.map(s=>[s.remote,s]));
  const {rows:local}=await tx.client.query<{name:string;done:boolean}>(`SELECT name,category='done' AS done FROM issue_statuses WHERE project_id=$1`,[target.projectId]);
  const byName=new Map(local.map(s=>[s.name,s.done])),statuses=new Map<string,boolean>();
  for (const [id,name] of Object.entries(target.mapping.statuses)) {
    const done=byName.get(name);
    if (done!==undefined) statuses.set(id,done);
  }
  const {rows}=await tx.client.query<Fact & {remote:string}>(`SELECT b.remote_id AS remote,c.field,
    extract(epoch FROM c.happened_at)::float8*1000 AS at,c.previous,c.following
    FROM peer_sync_bindings b JOIN peer_project_sprint_changes c ON c.binding_id=b.id
    WHERE b.site_id=$1 AND b.remote_id=ANY($2) ORDER BY b.remote_id,c.happened_at,c.event_id`,[target.siteId,derivedIds]);
  const histories=new Map<string,Fact[]>();
  for (const row of rows) {
    const history=histories.get(row.remote);
    if (history) history.push(row); else histories.set(row.remote,[row]);
  }
  const intervals=[...histories].flatMap(([remote,facts])=>deriveSprintIntervals(facts,catalog,statuses).map(row=>({...row,remote})));
  await replaceIntervals(tx,target,derivedIds,intervals);
}
