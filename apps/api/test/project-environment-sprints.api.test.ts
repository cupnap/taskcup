import assert from 'node:assert/strict';
import {test} from 'node:test';
import {passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {sprintWriter} from '../src/modules/peer-sync/project-environment-sprints';
import type {SourceEnvironment,SourceIssueEnvironment} from '../src/modules/peer-sync/project-environment';
import {clearSprintChanges,finishSprintChanges,invalidateSprintChanges,stageSprintChanges} from '../src/modules/peer-sync/project-environment-sprint-history';
import {PeerSyncStore} from '../src/modules/peer-sync/sync-store';

const start='2024-01-03T08:30:00Z',stop='2024-01-17T17:00:00Z';
const catalogue:SourceEnvironment={sprints:[{id:'37',name:'Earlier sprint',state:'closed',startDate:start,endDate:stop,completeDate:stop},
  {id:'72',name:'Сборка',state:'active',startDate:'2024-01-18T08:30:00Z'}]};
test('sprint and rank snapshot, catch-up, local changes and incomplete historical scope',async t=>{
  const f=await passFixture(t,new PassSource(3));
  const result=await f.start();
  const projectId=result.pass!.projectId;
  await f.phase('changes');
  const issues=await f.rows();
  const {rows:[target]}=await f.db.pool.query(`SELECT site_id AS "siteId",$2::uuid AS "projectId",mapping,external_author_id AS "externalAuthor",
    source_key AS "projectKey",direction FROM peer_project_passes WHERE source_site_id=$1`,[f.site.id,projectId]);
  const actor={id:f.admin.id,sysadmin:true,sessionId:''},store=f.app.get(PeerSyncStore);
  const write=(values:SourceIssueEnvironment[],env=catalogue)=>f.db.transaction(async tx=>{
    await sprintWriter.catalog?.({...tx,recordChanges:()=>{}},actor,target,env,store);
    await sprintWriter.issues?.(tx,actor,target,issues.map((row,i)=>({issueId:row.id,issue:{...sourceIssue(i+1),environment:values[i]}})),store);
  });
  const values=[{rank:'0|zzzzzz:',sprints:['37','72']},{rank:'0|hzzzzz:',sprints:['37']},{rank:'0|000001:',sprints:[]}];
  const snapshot=async()=> (await f.db.pool.query(`SELECT i.number,s.name,i.board_rank AS rank FROM issues i LEFT JOIN board_sprints s
    ON s.id=i.board_sprint_id WHERE i.project_id=$1 ORDER BY i.board_rank`,[projectId])).rows;
  await write(values);
  const original=await snapshot();
  const response=await f.request(f.admin,'/issues/SHOP-2');
  assert.equal(response.status,200);
  const issueDetail=await response.json() as {extensions:Record<string,unknown>};
  assert.deepEqual(issueDetail.extensions.sprintNames,['Earlier sprint']);
  assert.deepEqual(original.map(r=>[r.number,r.name]),[[3,null],[2,null],[1,'Сборка']]);
  assert.deepEqual((await f.db.pool.query('SELECT name,status FROM board_sprints WHERE project_id=$1 ORDER BY name',[projectId])).rows,
    [{name:'Earlier sprint',status:'completed'},{name:'Сборка',status:'active'}]);
  assert.equal((await f.db.pool.query(`SELECT FROM board_sprint_history h JOIN board_sprints s ON s.id=h.sprint_id
    WHERE s.project_id=$1 AND s.status='completed'`,[projectId])).rowCount,0);
  await write(values);
  assert.deepEqual(await snapshot(),original);
  await f.db.pool.query("UPDATE issues SET board_rank_override='f00000000000000000000001',board_sprint_id=NULL WHERE id=$1",[issues[0]!.id]);
  await f.db.pool.query("UPDATE board_sprints SET goal='Edited locally' WHERE project_id=$1 AND name='Сборка'",[projectId]);
  const changed:SourceEnvironment={sprints:catalogue.sprints!.map(s=>({...s,goal:'Changed remotely'}))};
  await write([{rank:'0|000000:',sprints:['72']},{rank:'0|000003:',sprints:['72']},{rank:'0|000008:',sprints:[]}],changed);
  const after=await snapshot();
  assert.deepEqual(after.map(r=>[r.number,r.name]),[[2,'Сборка'],[3,null],[1,null]]);
  assert.equal(after[2]!.rank,'f00000000000000000000001');
  assert.equal((await f.db.pool.query("SELECT goal FROM board_sprints WHERE project_id=$1 AND name='Сборка'",[projectId])).rows[0].goal,'Edited locally');
  const source=sourceIssue(2),done=(await f.db.pool.query("SELECT name FROM issue_statuses WHERE project_id=$1 AND category='done' LIMIT 1",[projectId])).rows[0].name;
  target.mapping.statuses.finished=done;
  await f.db.transaction(async tx=>{
    await clearSprintChanges(tx,target,[source.id]);
    await stageSprintChanges(tx,target,[
      {id:'1',issueId:source.id,author:null,created:start,changes:[{field:'sprint',from:null,to:'Earlier sprint',fromId:null,toId:'37'}]},
      {id:'2',issueId:source.id,author:null,created:stop,changes:[{field:'status',from:'Open',to:'Done',fromId:'s',toId:'finished'}]},
    ]);
    await finishSprintChanges(tx,target,[source.id]);
    await finishSprintChanges(tx,target,[source.id]);
  });
  assert.equal((await f.db.pool.query('SELECT FROM board_sprint_history WHERE issue_id=$1 AND imported_interval',[issues[1]!.id])).rowCount,1);
  await f.db.transaction(tx=>invalidateSprintChanges(tx,target,[source.id]));
  assert.equal((await f.db.pool.query('SELECT FROM board_sprint_history WHERE issue_id=$1 AND imported_interval',[issues[1]!.id])).rowCount,0);
  await write([{}, {}, {}],{});
  assert.deepEqual(await snapshot(),after);
});

test('past sprint reports omit unknown samples and preserve a documented completion even after the issue reopens',async t=>{
  const f=await passFixture(t,new PassSource(2)),result=await f.start();
  const projectId=result.pass!.projectId;
  await f.phase('changes');
  const {rows:[sprint]}=await f.db.pool.query(`INSERT INTO board_sprints(project_id,board_id,name,status,started_at,completed_at,imported_completion)
    SELECT $1,id,'Past sprint','completed',$2,$3,true FROM boards WHERE project_id=$1 RETURNING id,board_id`,[projectId,start,stop]);
  const report=async(kind:string)=>{
    const res=await f.request(f.admin,'/boards/'+sprint.board_id+'/reports?kind='+kind+(kind==='velocity'?'':'&sprintId='+sprint.id));
    assert.equal(res.status,200);
    return res.json() as Promise<{points:{completed?:number}[];done:{key:string}[];incomplete:{key:string}[]}>;
  };
  assert.deepEqual((await report('burndown')).points,[]);
  assert.deepEqual((await report('burnup')).points,[]);
  assert.deepEqual((await report('velocity')).points,[]);
  const [issue]=await f.rows();
  await f.db.pool.query(`INSERT INTO board_sprint_history(sprint_id,issue_id,entered_at,left_at,start_points,end_points,
    exit_outcome,done_at_exit,imported_interval) VALUES($1,$2,$3,$4,3,5,'done_at_completion',true,true)`,[sprint.id,issue!.id,start,stop]);
  assert.deepEqual((await report('sprint')).done.map(i=>i.key),['SHOP-1']);
  assert.equal((await report('velocity')).points[0]?.completed,5);
  const unmeasured=(await f.rows())[1]!;
  await f.db.pool.query('INSERT INTO board_imported_sprint_members(issue_id,sprint_id) VALUES($1,$2)',[unmeasured.id,sprint.id]);
  assert.deepEqual((await report('velocity')).points,[],'a known member without historical evidence cannot be counted as zero');
});

test('board estimate uses source field identity and preserves a later local estimate',async t=>{
  const f=await passFixture(t,new PassSource(1)),result=await f.start();
  await f.phase('changes');
  const {rows:[target]}=await f.db.pool.query(`SELECT site_id AS "siteId",$2::uuid AS "projectId",mapping,external_author_id AS "externalAuthor",
    source_key AS "projectKey",direction FROM peer_project_passes WHERE source_site_id=$1`,[f.site.id,result.pass!.projectId]);
  const [issue]=await f.rows(),store=f.app.get(PeerSyncStore),actor={id:f.admin.id,sysadmin:true,sessionId:''};
  await f.db.pool.query('UPDATE peer_project_passes SET environment=$2 WHERE site_id=$1',[target.siteId,
    {fields:[{id:'points',name:'Расчёт',kind:'number',global:true,service:'estimate'}]}]);
  const write=async(value:number|null)=>f.db.transaction(tx=>sprintWriter.issues!(tx,actor,target,
    [{issueId:issue!.id,issue:{...sourceIssue(1),environment:{fields:{points:value}}}}],store));
  const read=async()=> (await f.db.pool.query('SELECT story_points FROM issues WHERE id=$1',[issue!.id])).rows[0].story_points;
  await write(2);
  assert.equal(await read(),2);
  await write(5);
  assert.equal(await read(),5);
  await f.db.pool.query('UPDATE issues SET story_points=8 WHERE id=$1',[issue!.id]);
  await write(null);
  assert.equal(await read(),8);
});
