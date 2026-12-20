import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {DetailedSource,prepared,bodies,elapse,ordered,recover,upgrade,windows} from './fixtures/project-recovery';

// Pages that wait for recovery leave with their connection, as they would have in the previous release.
for (const state of ['running','paused','disabled','disconnected','in the middle of recovery','with a page that keeps failing'] as const)
  test('an upgraded source '+state+' is removed without a confirmation',async t=>{
    const reading=state==='in the middle of recovery',failing=state==='with a page that keeps failing';
    const f=await prepared(t,new DetailedSource(8,8),{comments:1},'gitlab');
    const url='/projects/'+f.main.id+'/peer-sites/'+f.site.id;
    const version=async()=>(await f.db.pool.query('SELECT version FROM peer_sites WHERE id=$1',[f.site.id])).rows[0].version;
    if (reading || failing) {
      if (failing) f.source.broken=(await ordered(f))[0]!;
      await recover(f);
      await elapse(f,0.5,failing?8:1);
      assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount!>0,true);
    } else {
      if (state!=='running' && state!=='disabled') await f.control(state==='paused'?'pause':'disconnect');
      await f.db.pool.query("UPDATE peer_project_passes SET ready_at='infinity'");
      if (state==='disabled') assert.ok((await f.request(f.admin,url,'PATCH',{version:await version(),enabled:false})).ok);
      await f.db.pool.query(await upgrade());
    }
    const removal=await (await f.request(f.admin,url+'/removal')).json();
    assert.deepEqual(removal.pending,{relations:0,files:0,details:0,history:0});
    const reply=await f.request(f.admin,url+'?version='+await version(),'DELETE');
    assert.equal(reply.status,204,await reply.text());
    const {rows}=await f.db.pool.query("SELECT pending_work->>'details' AS details FROM peer_project_reports WHERE reason='pending-at-disconnect'");
    if (reading || failing) assert.ok(Number(rows[0]?.details)>0,'the unread pages are named in the report');
  });

test('a page that keeps failing does not hold the recovery of its project',async t=>{
  const source=new DetailedSource(3,3);
  const f=await prepared(t,source,{comments:1});
  source.broken=(await ordered(f))[0]!;
  source.fail=()=>new SourceFailure('invalid-response');
  await recover(f);
  await elapse(f,0.5,2);
  assert.equal((await bodies(f)).length,2);
  // With nothing left to read for the first time, a poll opens no window for recovery until a retry is due.
  await f.db.pool.query("UPDATE peer_project_recovery_pages SET retry_at=now()+interval '4 hours'");
  source.calls=[];
  await elapse(f,0.5,3);
  assert.equal(source.calls.length,3);
  const {rows:[pass]}=await f.db.pool.query('SELECT recovery_until,checkpoint FROM peer_project_passes');
  assert.equal(pass.recovery_until,null);
  assert.equal(pass.checkpoint.details,'complete');
  assert.ok((await f.status())?.problems.some(p=>p.reason==='invalid-response'));
  source.broken='';
  await elapse(f,300);
  assert.equal((await bodies(f)).length,3);
});

test('reconnecting schedules skipped recovery exactly once',async t=>{
  const f=await prepared(t,new DetailedSource(1),{comments:1});
  await f.control('disconnect');
  await f.db.pool.query(await upgrade());
  f.source.ready=true;
  f.source.calls=[];
  await f.control('resume');
  await f.idle();
  assert.equal((await bodies(f)).length,1);
  await f.control('pause');
  await f.control('resume');
  await f.idle();
  assert.equal(f.source.calls.filter(c=>c.operation==='issues').length,1);
});

test('a dormant transfer neither reads nor reports recovery until it is resumed',async t=>{
  const f=await prepared(t,new DetailedSource(1),{comments:1});
  f.source.ready=true;
  for (const operation of ['pause','disconnect']) {
    await f.control(operation);
    await f.db.pool.query(await upgrade());
    f.source.calls=[];
    await f.wake();
    await new Promise(resolve=>setTimeout(resolve,500));
    assert.equal(f.source.calls.length,0,operation);
    assert.equal((await f.status())?.recoveryRemaining,undefined,operation);
  }
  await f.control('resume');
  await f.idle();
  assert.equal((await bodies(f)).length,1);
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
});

test('recovery interrupted by a disconnect starts over after reconnecting',async t=>{
  const f=await prepared(t,new DetailedSource(8,8),{comments:1},'gitlab');
  await recover(f);
  await f.idle();
  assert.equal((await f.status())?.recoveryRemaining,3);
  await f.control('disconnect');
  assert.equal((await f.status())?.recoveryRemaining,undefined);
  await f.control('resume');
  await f.idle();
  await windows(f,4);
  assert.equal((await bodies(f)).length,8);
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
});
