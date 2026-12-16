import assert from 'node:assert/strict';
import {test} from 'node:test';
import {passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import {ProjectWorker} from '../src/modules/peer-sync/project-worker';
import {response} from './issues-fixture';

test('local link batches finish before the first offline delta',async t=>{
  const source=new PassSource(60,60);
  source.issue=n=>({...sourceIssue(n),links:n===1?Array.from({length:59},(_,i)=>({
    type:{id:'10',name:'Blocks'},inward:false,other:sourceIssue(i+2),
  })):[]});
  const f=await passFixture(t,source);
  await f.start(()=>{source.before=async operation=>{if(operation==='changes') source.mode='offline';};});
  await until(async()=>(await f.passRow())?.last_problem==='retry'||undefined,'offline delta did not run',20000);
  const {rows:[counts]}=await f.db.pool.query(`SELECT count(*) FILTER(WHERE applied)::int AS applied,
    count(*) FILTER(WHERE ready)::int AS waiting FROM peer_project_links`);
  assert.deepEqual(counts,{applied:59,waiting:0});
});

test('disconnect reports each pending queue and records a manager override',async t=>{
  const f=await passFixture(t,new PassSource(1));
  await f.start();
  await f.idle();
  await f.control('pause');
  const {rows:[binding]}=await f.db.pool.query('SELECT id,site_id,remote_id FROM peer_sync_bindings WHERE remote_id IS NOT NULL');
  const site=binding.site_id;
  await f.db.pool.query(`INSERT INTO peer_project_links(site_id,remote_from,remote_to,link_type,reported_by)
    VALUES($1,$2,'another-issue','Blocks',$2)`,[site,binding.remote_id]);
  await f.db.pool.query(`INSERT INTO peer_project_detail_pages(site_id,binding_id,kind) VALUES($1,$2,'attachment'),($1,$2,'worklog')`,[site,binding.id]);
  await f.db.pool.query(`INSERT INTO peer_project_history_reads(site_id,issues) VALUES($1,$2)`,[site,JSON.stringify([{id:binding.remote_id}])]);
  const counts={relations:1,files:1,details:1,history:1};
  const disconnect=(force=false)=>f.request(f.admin,f.path+'/control','POST',{...f.selection,operation:force?'force-disconnect':'disconnect'});
  const refusal=await response<{error:{code:string;details:typeof counts}}>(await disconnect(),409);
  assert.equal(refusal.error.code,'PROJECT_CUTOVER_PENDING');
  assert.deepEqual(refusal.error.details,counts);
  assert.equal((await f.status())?.state,'paused');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[(await f.status())!.projectId,f.viewer.id]);
  await f.db.pool.query("UPDATE permission_extension_rules SET principals=array_append(principals,'role:viewer') WHERE action='peer-sync.manage'");
  const delegated=await f.request(f.viewer,f.path+'/control','POST',{...f.selection,operation:'disconnect'});
  assert.equal((await response<{error:{code:string}}>(delegated,409)).error.code,'PROJECT_CUTOVER_PENDING');
  const denied=await f.request(f.viewer,f.path+'/control','POST',{...f.selection,operation:'force-disconnect'});
  assert.ok([403,404].includes(denied.status));
  assert.equal((await f.status())?.state,'paused');
  f.source.mode='offline';
  const reads=f.source.calls.length;
  await response(await disconnect(true),200);
  assert.equal(f.source.calls.length,reads);
  assert.equal((await f.status())?.state,'disconnected');
  const repeated=await response<{error:{details:typeof counts}}>(await disconnect(),409);
  assert.deepEqual(repeated.error.details,counts);
  await response(await disconnect(true),200);
  const report=await (await f.request(f.admin,f.path+'/report?remoteProject='+f.selection.remoteProject)).json();
  assert.deepEqual(report.items.find((r:{reason:string})=>r.reason==='pending-at-disconnect')?.pending,counts);
  const audit=await f.db.pool.query("SELECT object_name FROM audit_entries WHERE object_id=$1 AND object_name LIKE 'Disconnected with pending work%'",[site]);
  assert.equal(audit.rowCount,1);
  for(const [kind,count] of Object.entries(counts)) assert.match(audit.rows[0]?.object_name,new RegExp(kind+'='+count));
});

test('each queue can independently stop cutover before any source request',async t=>{
  const f=await passFixture(t,new PassSource(1));
  await f.start();
  await f.idle();
  await f.control('pause');
  f.source.mode='offline';
  const reads=f.source.calls.length;
  const {rows:[binding]}=await f.db.pool.query('SELECT id,site_id,remote_id FROM peer_sync_bindings WHERE remote_id IS NOT NULL');
  const same=[binding.site_id,binding.id];
  const queues=[
    {name:'relations',table:'peer_project_waiting_children',insert:`(site_id,remote_id,parent_id,issue) VALUES($1,$2,'parent','{}')`},
    {name:'files',table:'peer_project_detail_retries',insert:`(site_id,binding_id,kind,retry_at) VALUES($1,$2,'attachment',now())`},
    {name:'details',table:'peer_project_documents',insert:'(site_id,binding_id) VALUES($1,$2)'},
    {name:'details',table:'peer_project_missing_issues',insert:'(site_id,binding_id) VALUES($1,$2)'},
    {name:'details',table:'peer_project_issue_retries',insert:"(site_id,remote_id,remote_key) VALUES($1,$2,'SHOP-2')"},
    {name:'details',table:'peer_project_detail_retries',insert:"(site_id,binding_id,kind,retry_at) VALUES($1,$2,'comment',now())"},
    {name:'history',table:'peer_project_history_reads',insert:'(site_id,issues) VALUES($1,jsonb_build_array($2::text))'},
  ];
  for (const queue of queues) {
    await f.db.pool.query('INSERT INTO '+queue.table+queue.insert,same);
    const refusal=await response<{error:{details:Record<string,number>}}>(
      await f.request(f.admin,f.path+'/control','POST',{...f.selection,operation:'disconnect'}),409);
    assert.deepEqual(refusal.error.details,{relations:0,files:0,details:0,history:0,[queue.name]:1},queue.table);
    await f.db.pool.query('DELETE FROM '+queue.table+' WHERE site_id=$1',[binding.site_id]);
  }
  await f.app.get(ProjectWorker).onModuleDestroy();
  await f.db.pool.query(`INSERT INTO peer_project_subtask_repairs(issue_id)
    SELECT issue_id FROM peer_sync_bindings WHERE id=$1`,[binding.id]);
  const repair=await response<{error:{details:{relations:number}}}>(
    await f.request(f.admin,f.path+'/control','POST',{...f.selection,operation:'disconnect'}),409);
  assert.equal(repair.error.details.relations,1);
  assert.equal(f.source.calls.length,reads);
  assert.equal((await f.status())?.state,'paused');
});

test('a queue populated during the remote inventory check fences the final disconnect',async t=>{
  const f=await passFixture(t,new PassSource(1));
  await f.start();
  await f.idle();
  await f.control('pause');
  f.source.before=async operation=>{
    if(operation==='issues') await f.db.pool.query(`INSERT INTO peer_project_detail_pages(site_id,binding_id,kind)
      SELECT site_id,id,'worklog' FROM peer_sync_bindings WHERE remote_id IS NOT NULL`);
  };
  const result=await response<{error:{code:string;details:{details:number}}}>(
    await f.request(f.admin,f.path+'/control','POST',{...f.selection,operation:'disconnect'}),409);
  assert.equal(result.error.code,'PROJECT_CUTOVER_PENDING');
  assert.equal(result.error.details.details,1);
  assert.equal((await f.status())?.state,'paused');
});

test('locally ready work commits while a source read is still in flight',async t=>{
  const f=await passFixture(t,new PassSource(2));
  await f.start();
  await f.idle();
  let unblock!:()=>void;
  const gate=new Promise<void>(resolve=>{unblock=resolve;});
  let entered=false;
  f.source.before=async operation=>{
    if(operation==='changes') {entered=true;await gate;}
  };
  await f.wake();
  try {
    await until(async()=>entered||undefined,'source delta did not start');
    const original=await f.passRow();
    assert.ok(original?.lease);
    const from=sourceIssue(1),to=sourceIssue(2);
    await f.db.pool.query(`INSERT INTO peer_project_links(site_id,remote_from,remote_to,link_type,reported_by,ready)
      VALUES($1,$2,$3,'Blocks',$2,true)`,[original.site_id,from.id,to.id]);
    await until(async()=>(await f.db.pool.query("SELECT FROM peer_project_links WHERE applied AND local_link IS NOT NULL")).rowCount||undefined,
      'ready link is blocked by the source read',10000);
    assert.equal((await f.passRow())?.lease,original.lease);
  } finally {unblock();}
});

test('force with no pending work still needs a matching source inventory',async t=>{
  const f=await passFixture(t,new PassSource(1));
  await f.start();
  await f.idle();
  await f.control('pause');
  f.source.issues=async()=>({items:[sourceIssue(1),sourceIssue(2)],next:null,watermark:'new'});
  const force=await f.request(f.admin,f.path+'/control','POST',{...f.selection,operation:'force-disconnect'});
  assert.equal((await response<{error:{code:string}}>(force,409)).error.code,'PROJECT_CUTOVER_MISMATCH');
  assert.equal((await f.status())?.state,'paused');
});
