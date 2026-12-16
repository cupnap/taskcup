import type {ProjectSyncStatus} from '@taskcup/shared';
import {response} from './issues-fixture';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {gate,jiraIssue,remoteProject,verifyJira} from './fixtures/jira-verify';
import {until} from './fixtures/webhooks';
import {ProjectRelations,stageProjectRelations} from '../src/modules/peer-sync/project-relations';

function sourceWithLinks(last:number) {
  const source=new PassSource(60,60);
  source.issue=n=>({...sourceIssue(n),links:n===1?Array.from({length:last-1},(_,i)=>({
    type:{id:'10',name:'Blocks'},inward:false,other:sourceIssue(i+2),
  })):[]});
  return source;
}

for(const initial of [59,50]) test(initial===59?'ready links commit during a held delta':'nine row-locked links block cutover and source disconnection',async t=>{
  const source=sourceWithLinks(initial+1);
  const f=await passFixture(t,source);
  const delta=gate(t);
  const started=await f.start(()=>{source.before=async operation=>{
    if(operation==='changes') await delta.block();
  };});
  try {
    await until(async()=>delta.entered(),'first delta was not held');
    const pass=(await f.passRow())!;
    const site=pass.site_id;
    assert.ok(pass.lease);
    const counts=async()=>(await f.db.pool.query(`SELECT count(*) FILTER(WHERE applied AND local_link IS NOT NULL)::int AS copied,
      count(*) FILTER(WHERE ready)::int AS waiting FROM peer_project_links WHERE site_id=$1`,[site])).rows[0];
    const state=async()=>(await f.db.pool.query(`SELECT state,direction,phase,snapshot_completed,checkpoint,lease,source_site_id
      FROM peer_project_passes WHERE site_id=$1`,[site])).rows[0];
    const complete=await until(async()=>{
      const count=await counts();
      return count.copied===initial?count:undefined;
    },'all links materialized with the first delta still held');
    assert.deepEqual(complete,{copied:initial,waiting:0});
    assert.equal((await state()).lease,pass.lease);
    t.diagnostic(JSON.stringify({checkpoint:'first delta still in flight',...complete,leaseUnchanged:true}));
    if (initial===59) return;

    const target={siteId:site,projectId:started.pass!.projectId};
    const worker=f.app.get(ProjectRelations);
    const materialize=worker.materialize.bind(worker);
    let hold=true;
    t.mock.method(worker,'materialize',async(...args:Parameters<typeof materialize>)=>{
      if(hold) return 0;
      return materialize(...args);
    });
    try {
      await f.db.transaction(tx=>stageProjectRelations(tx,target,[sourceWithLinks(60).issue(1)]));
      const lock=await f.db.pool.connect();
      try {
        await lock.query('BEGIN');
        const locked=await lock.query('SELECT FROM peer_project_links WHERE site_id=$1 AND ready FOR UPDATE',[site]);
        assert.equal(locked.rowCount,9);
        hold=false;
        const before=await state();
        assert.deepEqual(await counts(),{copied:50,waiting:9});
        const cutover=await f.request(f.admin,f.path+'/control','POST',{...f.selection,operation:'disconnect'});
        const body=await cutover.json();
        const after=await state();
        const remaining=await counts();
        t.diagnostic(JSON.stringify({operation:'project cutover / disconnect',http:cutover.status,error:body.error,
          stateBefore:before.state,stateAfter:after.state,samePass:JSON.stringify(before)===JSON.stringify(after),...remaining}));
        assert.equal(cutover.status,409);
        assert.equal(body.error.code,'PROJECT_CUTOVER_PENDING');
        assert.deepEqual(body.error.details,{relations:9,files:0,details:0,history:0});
        assert.deepEqual(after,before);
        assert.deepEqual(remaining,{copied:50,waiting:9});

        const sourcePath=f.path.slice(0,-'/project-sync'.length);
        const version=(await f.db.pool.query('SELECT version FROM peer_sites WHERE id=$1',[f.site.id])).rows[0].version;
        const remove=await f.request(f.admin,sourcePath+'?version='+version,'DELETE');
        const removed=remove.status===204?null:await remove.json();
        const afterDelete=await state();
        t.diagnostic(JSON.stringify({operation:'delete source connection',http:remove.status,error:removed?.error,
          stateBefore:before.state,stateAfter:afterDelete.state,sourceAttached:afterDelete.source_site_id!==null,...await counts()}));
        assert.equal(remove.status,409,'deleting the source also disconnects this pass');
        assert.deepEqual(removed?.error?.details,{relations:9,files:0,details:0,history:0});
        assert.deepEqual(afterDelete,before);
      } finally {await lock.query('ROLLBACK');lock.release();}
    } finally {hold=false;}
  } finally {delta.release();}
});

test('source removal totals all four queues and records a manager override on each affected pass',async t=>{
  const first=jiraIssue();
  const secondProject={...remoteProject,id:'10002',key:'PACK'};
  const second=jiraIssue(2,{},secondProject);
  const f=await verifyJira(t,{issues:[first,second],projects:[remoteProject,secondProject],delta:[]});
  for (const project of [remoteProject,secondProject]) {
    await f.importProject(project.id);
    const pass=await f.idle(project.id);
    await f.control('pause',project.id);
    await f.addViewer(pass.project_id);
    const {rows:[binding]}=await f.db.pool.query('SELECT id FROM peer_sync_bindings WHERE site_id=$1',[pass.site_id]);
    await f.db.pool.query(`INSERT INTO peer_project_waiting_children(site_id,remote_id,parent_id,issue)
      VALUES($1,'child','parent','{}')`,[pass.site_id]);
    await f.db.pool.query(`INSERT INTO peer_project_detail_pages(site_id,binding_id,kind)
      VALUES($1,$2,'attachment'),($1,$2,'comment')`,[pass.site_id,binding.id]);
    await f.db.pool.query("INSERT INTO peer_project_history_reads(site_id,issues) VALUES($1,'[{}]')",[pass.site_id]);
  }
  await f.db.pool.query("UPDATE permission_extension_rules SET principals=array_append(principals,'role:viewer') WHERE action='peer-sync.manage'");
  const counts={relations:2,files:2,details:2,history:2};
  for (const [user,canForce] of [[f.admin,true],[f.viewer,false]] as const) {
    const preview=await f.request(user,f.path+'/removal');
    assert.equal(preview.status,200);
    assert.deepEqual(await preview.json(),{pending:counts,canForce});
  }
  const remove=(user:typeof f.admin,force=false)=>f.request(user,f.path+'?version=1'+(force?'&force=true':''),'DELETE');
  const blocked=await remove(f.admin);
  assert.equal(blocked.status,409);
  assert.deepEqual((await blocked.json()).error.details,counts);
  assert.equal((await remove(f.viewer,true)).status,403);
  const firstPass=await f.readPass(remoteProject.id);
  await f.db.pool.query("UPDATE project_members SET role='admin' WHERE user_id=$1 AND project_id=ANY($2)",
    [f.viewer.id,[f.main.id,firstPass!.project_id]]);
  const partial=await f.request(f.viewer,f.path+'/removal');
  assert.deepEqual(await partial.json(),{pending:counts,canForce:false});
  assert.equal((await remove(f.viewer,true)).status,403);
  const rows=()=>f.db.pool.query('SELECT source_site_id,state FROM peer_project_passes ORDER BY site_id');
  assert.deepEqual((await rows()).rows,Array(2).fill({source_site_id:f.site.id,state:'paused'}));
  assert.equal((await remove(f.admin,true)).status,204);
  assert.deepEqual((await rows()).rows,Array(2).fill({source_site_id:null,state:'disconnected'}));
  const evidence=await f.db.pool.query(`SELECT r.pending_work,a.object_name FROM peer_project_reports r
    JOIN audit_entries a ON a.object_id=r.site_id AND a.object_name LIKE 'Disconnected with pending work%'
    WHERE r.reason='pending-at-disconnect'`);
  assert.equal(evidence.rowCount,2);
  for (const row of evidence.rows) {
    assert.deepEqual(row.pending_work,{relations:1,files:1,details:1,history:1});
    for (const kind of Object.keys(counts)) assert.ok(row.object_name.includes(kind+'=1'));
  }
});

async function newConnection(f:Awaited<ReturnType<typeof passFixture>>) {
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',
    {name:'Replacement warehouse',provider:'jira-cloud',baseUrl:'https://warehouse.example'}),201);
  const path=sites+'/'+site.id;
  await response(await f.request(f.admin,path+'/sync','PUT',{version:0,enabled:false,actorId:null,syncComments:true,
    syncAttachments:true,syncWorklogs:true,statuses:[],credential:{kind:'token',email:'operator@example.test',token:'new-fixture'}}),200);
  return {site,path:path+'/project-sync'};
}

test('R3: disputed key survives connection deletion; stale response cannot claim either issue',async t=>{
  const source=new PassSource(1);
  const f=await passFixture(t,source);
  const started=await f.start();
  const initial=await f.idle();
  const [original]=await f.rows();
  const reused={...sourceIssue(2),key:'SHOP-1',title:'Новый владелец номера'};
  const renamed={...sourceIssue(1),key:'SHOP-7',title:'Прежний владелец номера',updated:'2026-03-08T11:24:00Z'};
  const bindings=async()=>(await f.db.pool.query(`SELECT b.remote_id,b.remote_key,i.id,i.title
    FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id WHERE b.site_id=$1 ORDER BY b.remote_id`,[initial.site_id])).rows;
  const disputes=async()=>(await f.db.pool.query('SELECT remote_id,remote_key,ready FROM peer_project_issue_retries WHERE site_id=$1',[initial.site_id])).rows;
  source.changeItems=[reused];
  await f.wake();
  await until(async()=>{const rows=await disputes();return rows.length?rows:undefined;},'key dispute was not queued');
  await f.idle();
  const before=await disputes();
  assert.deepEqual(before,[{remote_id:reused.id,remote_key:reused.key,ready:false}]);
  const held=gate(t);
  const changes=source.changes.bind(source);
  let block=true,staleReturned=false;
  source.changes=async(...args)=>{
    if(!block)return changes(...args);
    block=false;
    await held.block();
    staleReturned=true;
    return {items:[{...renamed,title:'Устаревший ответ старого подключения'},reused],next:null,watermark:'stale'};
  };
  await f.wake();
  try {
    await until(async()=>held.entered(),'old connection did not request the delta');
    const version=(await f.db.pool.query('SELECT version FROM peer_sites WHERE id=$1',[f.site.id])).rows[0].version;
    const path=f.path.slice(0,-'/project-sync'.length)+'?version='+version;
    const refusal=await f.request(f.admin,path,'DELETE');
    assert.equal(refusal.status,409);
    assert.deepEqual((await refusal.json()).error.details,{relations:0,files:0,details:1,history:0});
    const removed=await f.request(f.admin,path+'&force=true','DELETE');
    const detached=(await f.db.pool.query('SELECT source_site_id,state,lease FROM peer_project_passes WHERE site_id=$1',[initial.site_id])).rows[0];
    const queuedAfterDeletion=await disputes();
    source.changeItems=[renamed];
    Object.assign(source,{readIssues:async()=>[renamed,reused]});
    const next=await newConnection(f);
    const rebound=await response<ProjectSyncStatus>(await f.request(f.admin,next.path+'/start','POST',
      {...f.selection,mapping:{types:{},statuses:{},priorities:{},people:{}}}),200);
    held.release();
    const rows=await until(async()=>{const rows=await bindings();return rows.length===2 && rows[0]?.title===renamed.title?rows:undefined;},'disputed issue did not materialize after reconnect',15000);
    const staleHistory=(await f.db.pool.query(`SELECT FROM issue_history WHERE issue_id=$1
      AND row_to_json(issue_history)::text LIKE '%Устаревший ответ старого подключения%'`,[original!.id])).rowCount;
    const queuedAfterReconnect=await disputes();
    t.diagnostic(JSON.stringify({before,removed:removed.status,detached,queuedAfterDeletion,rebound:rebound.pass?.projectId===started.pass?.projectId,staleReturned,rows,staleHistory,queuedAfterReconnect}));
    assert.equal(removed.status,204);
    assert.deepEqual(detached,{source_site_id:null,state:'disconnected',lease:null});
    assert.deepEqual(queuedAfterDeletion,before);
    assert.equal(rebound.pass?.projectId,started.pass?.projectId);
    assert.equal(staleReturned,true);
    assert.equal(rows[0]?.id,original!.id);
    assert.deepEqual(rows.map(r=>[r.remote_id,r.remote_key,r.title]),[[renamed.id,renamed.key,renamed.title],[reused.id,reused.key,reused.title]]);
    assert.equal(staleHistory,0);
    assert.deepEqual(queuedAfterReconnect,[]);
  } finally {held.release();}
});
