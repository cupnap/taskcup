import {canonicalJson,tokenAllows,type Actor} from '@taskcup/shared';
import {randomUUID} from 'node:crypto';
import {restoreSprintMemberships} from '../boards';
import type {Transaction} from '../../core';
import type {EnvironmentDestination,EnvironmentWriter} from './project-environment-write';
import type {EnvironmentIssue,SourceSprint} from './project-environment';
import {reportProblems} from './project-reports';
import type {PeerSyncStore} from './sync-store';
import {releaseSprintMembers} from './project-environment-sprint-close';
import {writeSprintEstimates} from './project-environment-sprint-estimates';
import {siteZone,sprintsInZone} from './project-environment-sprint-days';
import {reportSprintLevels} from './project-environment-sprint-levels';
import {writeSprintRanks} from './project-environment-sprint-ranks';
import './project-environment-sprint-display';
import {writeSprintIntervals} from './project-environment-sprint-history';

type SprintSnapshot={name:string;goal:string;status:'active'|'planned'|'completed';start:string|null;end:string|null;
  started:string|null;completed:string|null};
type Existing={remote:string;id:string;current:SprintSnapshot|null;baseline:SprintSnapshot|null;open:boolean;foreignMembers:boolean};

function snapshot(input:SourceSprint):SprintSnapshot|null {
  const started=input.state==='future'?null:input.openDate??input.startDate;
  const completed=input.state==='closed'?input.completeDate:null;
  if (!input.name.trim() || Array.from(input.name).length>120 || (input.state!=='future' && !started) || (input.state==='closed' && !completed)) return null;
  for (const date of [input.startDate,input.endDate,started,completed]) if (date && !Number.isFinite(Date.parse(date))) return null;
  const start=input.startDate?.slice(0,10)??null,end=input.endDate?.slice(0,10)??null;
  if (start && end && end<start || completed && started && Date.parse(completed)<Date.parse(started)) return null;
  return {name:input.name,goal:input.goal??'',status:input.state==='closed'?'completed':input.state==='future'?'planned':'active',
    start,end,started:started?new Date(started).toISOString():null,completed:completed?new Date(completed).toISOString():null};
}

async function writeCatalogue(tx:Transaction,actor:Actor,target:EnvironmentDestination,items:SourceSprint[],store:PeerSyncStore,inline=false) {
  if (!items.length) return;
  const site=target.siteId,project=target.projectId;
  const {rows:[board]}=await tx.client.query<{id:string}>(`SELECT id FROM boards WHERE project_id=$1 AND kind='scrum'
    AND filter_id IS NULL AND location_user_id IS NULL AND coalesce(location_project_id,project_id)=$1 ORDER BY id LIMIT 1 FOR SHARE`,[project]);
  if (!board || !tokenAllows(actor,'sprint.configure') || !await store.access.can(actor,'sprint.manage',{projectId:project},tx.client,'write') ||
    !await store.access.can(actor,'board.view',{projectId:project},tx.client,'read')) {
    await reportProblems(tx,site,items.map(i=>({id:'sprint:'+i.id,reason:'unmapped'})));
    return;
  }
  let active:Set<string>|undefined;
  if (items.some(item=>item.state==='active')) {
    const {rows:[setting]}=await tx.client.query<{parallel_sprints:boolean}>('SELECT parallel_sprints FROM board_settings FOR UPDATE');
    if (!setting?.parallel_sprints) {
      const current=await tx.client.query<{id:string}>("SELECT id FROM board_sprints WHERE board_id=$1 AND status='active' AND deleted_at IS NULL",[board.id]);
      active=new Set(current.rows.map(s=>s.id));
    }
  }
  await tx.client.query(`SELECT s.id FROM peer_project_environment_refs r JOIN board_sprints s ON s.id=r.local_id
    WHERE r.site_id=$1 AND r.kind='sprint' AND r.remote_id=ANY($2) ORDER BY s.id FOR UPDATE OF s`,[site,items.map(i=>i.id)]);
  const {rows}=await tx.client.query<Existing>(`SELECT r.remote_id AS remote,r.local_id AS id,r.baseline,
    CASE WHEN s.id IS NOT NULL THEN jsonb_build_object('name',s.name,'goal',s.goal,'status',s.status,'start',s.start_date,
        'end',s.end_date,'started',to_char(s.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'completed',to_char(s.completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END AS current,
    EXISTS(SELECT FROM issues i WHERE i.board_sprint_id=s.id AND i.deleted_at IS NULL) AS open,
    EXISTS(SELECT FROM board_sprint_history h WHERE h.sprint_id=s.id AND h.project_id<>$3 AND h.left_at IS NULL) AS "foreignMembers"
    FROM peer_project_environment_refs r LEFT JOIN board_sprints s ON s.id=r.local_id AND s.deleted_at IS NULL
      AND s.project_id=$3 AND s.board_id=$4
    WHERE r.site_id=$1 AND r.kind='sprint' AND r.remote_id=ANY($2)`,[site,items.map(i=>i.id),project,board.id]);
  const existing=new Map(rows.map(row=>[row.remote,row]));
  const problems:{id:string;reason:string}[]=[],write:{id:string;remote:string;data:SprintSnapshot}[]=[];
  const unique=[...new Map(items.map(i=>[i.id,i])).values()].sort((a,b)=>Number(a.state==='active')-Number(b.state==='active'));
  for (const item of unique) {
    const row=existing.get(item.id);
    const prior=inline?row?.current:null;
    const source=prior?{goal:prior.goal,startDate:prior.started??prior.start,endDate:prior.end,completeDate:prior.completed,...item}:item;
    const data=snapshot(source),id='sprint:'+item.id;
    if (!data) {problems.push({id,reason:'unmapped'});continue;}
    if (row && (row.foreignMembers || canonicalJson(row.current)!==canonicalJson(row.baseline))) {problems.push({id,reason:'conflict'});continue;}
    if (row && canonicalJson(row.current)===canonicalJson(data)) continue;
    // Moving an active member closes its native interval. Do that while the sprint
    // is still active; an imported completion can predate our first observation.
    if (row?.open && data.status==='completed') {
      const closing=await releaseSprintMembers(tx,actor,target,store,row.id);
      if (closing==='conflict') problems.push({id,reason:'conflict'});
      if (closing!=='ready') continue;
    }
    const localId=row?.id??randomUUID();
    if (data.status==='active' && active?.size && !active.has(localId)) {problems.push({id,reason:'unmapped'});continue;}
    if (data.status==='active') active?.add(localId); else active?.delete(localId);
    write.push({remote:item.id,id:localId,data});
  }
  if (write.length) {
    await tx.client.query(`INSERT INTO board_sprints(id,project_id,board_id,name,goal,status,start_date,end_date,started_at,completed_at,imported_completion)
      SELECT id,$1,$2,data->>'name',data->>'goal',data->>'status',(data->>'start')::date,(data->>'end')::date,
        (data->>'started')::timestamptz,(data->>'completed')::timestamptz,data->>'status'='completed'
      FROM jsonb_to_recordset($3::jsonb) x(id uuid,data jsonb)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,goal=excluded.goal,status=excluded.status,start_date=excluded.start_date,
        end_date=excluded.end_date,started_at=excluded.started_at,completed_at=excluded.completed_at,imported_completion=excluded.imported_completion`,
      [project,board.id,JSON.stringify(write)]);
    await tx.client.query(`INSERT INTO peer_project_environment_refs(site_id,kind,remote_id,local_id,baseline)
      SELECT $1,'sprint',remote,id,data FROM jsonb_to_recordset($2::jsonb) x(remote text,id uuid,data jsonb)
      ON CONFLICT(site_id,kind,remote_id) DO UPDATE SET baseline=excluded.baseline`,[site,JSON.stringify(write)]);
  }
  await reportProblems(tx,site,problems);
}

async function writeMemberships(tx:Transaction,target:EnvironmentDestination,rows:EnvironmentIssue[]) {
  const memberships=rows.flatMap(({issueId,issue})=>{
    const ids=issue.environment?.sprints;
    const closed=(issue.environment?.sprintDefinitions??[]).filter(s=>s.state==='closed').map(s=>s.id);
    return ids?[{id:issueId,ids,remote:issue.id,closed}]:[];
  });
  if (!memberships.length) return;
  const {rows:decisions}=await tx.client.query<{id:string;binding:string;remote:string;next:string|null;previous:string|null;conflict:boolean;unknown:boolean}>(`
    SELECT x.id,x.remote,b.id AS binding,i.board_sprint_id AS previous,current.id AS next,
      CASE WHEN v.binding_id IS NULL THEN i.board_sprint_id IS NOT NULL
        ELSE v.baseline IS DISTINCT FROM coalesce(to_jsonb(i.board_sprint_id),'null'::jsonb) END AS conflict,
      EXISTS (SELECT FROM unnest(x.ids) id WHERE NOT EXISTS (SELECT FROM peer_project_environment_refs r
        JOIN board_sprints s ON s.id=r.local_id AND s.deleted_at IS NULL WHERE r.site_id=$1 AND r.kind='sprint' AND r.remote_id=id.id)) AS unknown
    FROM jsonb_to_recordset($2::jsonb) x(id uuid,ids text[],remote text,closed text[])
    JOIN issues i ON i.id=x.id AND i.project_id=$3 JOIN issue_types t ON t.id=i.type_id AND NOT t.subtask AND NOT t.epic
    JOIN peer_sync_bindings b ON b.issue_id=i.id AND b.site_id=$1
    LEFT JOIN peer_project_environment_values v ON v.binding_id=b.id AND v.kind='sprint'
    LEFT JOIN LATERAL (SELECT s.id FROM unnest(x.ids) WITH ORDINALITY entry(id,ord)
      JOIN peer_project_environment_refs r ON r.site_id=$1 AND r.kind='sprint' AND r.remote_id=entry.id
      JOIN board_sprints s ON s.id=r.local_id AND s.project_id=i.project_id AND s.deleted_at IS NULL AND s.status<>'completed'
      WHERE entry.id<>ALL(x.closed) AND NOT EXISTS (SELECT FROM peer_project_passes p,jsonb_array_elements(p.environment->'sprints') item
        WHERE p.site_id=$1 AND item->>'id'=entry.id AND item->>'state'='closed')
      ORDER BY (s.status='active') DESC,entry.ord DESC LIMIT 1) current ON true`,[target.siteId,JSON.stringify(memberships),target.projectId]);
  const eligible=decisions.filter(row=>!row.conflict && !row.unknown);
  const updated=eligible.filter(row=>row.previous!==row.next);
  await restoreSprintMemberships(tx,target.projectId,updated);
  if (eligible.length) await tx.client.query(`INSERT INTO peer_project_environment_values(binding_id,kind,baseline)
    SELECT binding,'sprint',coalesce(to_jsonb(x.next),'null'::jsonb) FROM jsonb_to_recordset($1::jsonb) x(binding uuid,next uuid)
    ON CONFLICT(binding_id,kind) DO UPDATE SET baseline=excluded.baseline WHERE peer_project_environment_values.baseline<>excluded.baseline`,
    [JSON.stringify(eligible)]);
  if (eligible.length) await tx.client.query(`WITH observed AS MATERIALIZED (
      SELECT x.id,r.local_id AS sprint FROM jsonb_to_recordset($2::jsonb) x(id uuid,ids text[])
      JOIN peer_project_environment_refs r ON r.site_id=$1 AND r.kind='sprint' AND r.remote_id=ANY(x.ids)
      WHERE x.id=ANY($3::uuid[])
    ), removed AS (
      DELETE FROM board_imported_sprint_members m WHERE m.issue_id=ANY($3::uuid[]) AND NOT EXISTS (
        SELECT FROM observed o WHERE o.id=m.issue_id AND o.sprint=m.sprint_id)
    ) INSERT INTO board_imported_sprint_members(issue_id,sprint_id) SELECT id,sprint FROM observed ON CONFLICT DO NOTHING`,
    [target.siteId,JSON.stringify(memberships),eligible.map(r=>r.id)]);
  // A sprint chosen in Taskcup stays; the finished sprints of the source are its history all the same. Jira pairs keep their own rules.
  const planned=decisions.filter(row=>row.conflict).map(row=>row.id);
  if (planned.length && target.writeback?.mode!=='pairs') await tx.client.query(`INSERT INTO board_imported_sprint_members(issue_id,sprint_id)
    SELECT x.id,s.id FROM jsonb_to_recordset($2::jsonb) x(id uuid,ids text[])
    JOIN peer_project_environment_refs r ON r.site_id=$1 AND r.kind='sprint' AND r.remote_id=ANY(x.ids)
    JOIN board_sprints s ON s.id=r.local_id AND s.deleted_at IS NULL AND s.status='completed'
    WHERE x.id=ANY($3::uuid[]) ON CONFLICT DO NOTHING`,[target.siteId,JSON.stringify(memberships),planned]);
  await reportProblems(tx,target.siteId,decisions.filter(r=>r.conflict || r.unknown).map(r=>({id:r.remote,reason:r.conflict?'conflict':'unmapped'})));
}

export const sprintWriter:EnvironmentWriter={
  catalog:async(tx,actor,target,env,store)=>writeCatalogue(tx,actor,target,env.sprints??[],store),
  async issues(tx,actor,target,rows,store) {
    await writeSprintEstimates(tx,actor,target,rows,store);
    const items=rows.filter(({issue})=>issue.environment?.sprints!==undefined || issue.environment?.rank!==undefined || issue.environment?.sprintMemberships!==undefined);
    if (!items.length) return;
    const definitions=items.flatMap(row=>row.issue.environment?.sprintDefinitions??[]);
    if (definitions.length) await writeCatalogue(tx,actor,target,sprintsInZone(definitions,await siteZone(tx.client)),store,true);
    const allowed=await store.access.can(actor,'board.rank',{projectId:target.projectId},tx.client,'write')?
      await store.access.workflowAllowedIssues(actor,'board.rank',target.projectId,items.map(i=>i.issueId),tx.client):new Set();
    const eligible=items.filter(i=>allowed.has(i.issueId));
    await reportProblems(tx,target.siteId,items.filter(i=>!allowed.has(i.issueId)).map(i=>({id:i.issue.id,reason:'unmapped'})));
    await writeMemberships(tx,target,eligible);
    await reportSprintLevels(tx,target,eligible);
    await writeSprintRanks(tx,target,eligible);
    await writeSprintIntervals(tx,target,eligible);
  },
};
