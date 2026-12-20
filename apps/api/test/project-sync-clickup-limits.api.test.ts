import assert from 'node:assert/strict';
import {test} from 'node:test';
import {bulkTask,ids,task} from './fixtures/project-source-clickup';
import {clickUpSetup,settled,transfer} from './fixtures/project-sync-clickup';
import {until} from './fixtures/webhooks';

// https://developer.clickup.com/docs/rate-limits counts the requests of a token, and other work may share it.
for (const left of [8,20,40])
  test('a transfer, later changes and the next full reading finish with '+left+' requests a minute left on the token',async t=>{
    const setupResult=await clickUpSetup(t),{f,remote,site}=setupResult,{state}=remote;
    state.bulk=Array.from({length:12},(_,index)=>bulkTask(index));
    state.activeLists=Array.from({length:12},(_,index)=>({id:String(2000+index),name:'Season '+index}));
    Object.assign(state,{talk:30,retryAfter:'0',window:left,budget:left});
    // A refusal makes the transfer wait longer each time; the test does not.
    const hurry=setInterval(()=>void f.db.pool.query(`UPDATE peer_project_passes SET ready_at=clock_timestamp()
      WHERE source_site_id=$1 AND lease IS NULL AND failures>0 AND ready_at>clock_timestamp()`,[site.id]).catch(()=>{}),200);
    t.after(()=>clearInterval(hurry));
    // Within a minute that is nearly over the first answer may be a request to try again.
    await transfer(setupResult,undefined,2);
    const pass=await settled(setupResult);
    const titles=async()=>(await f.db.pool.query<{id:string;title:string}>(`SELECT b.remote_id AS id,i.title FROM peer_sync_bindings b
      JOIN issues i ON i.id=b.issue_id WHERE b.site_id=$1`,[pass.site_id])).rows;
    const wake=(snapshot=false)=>f.db.pool.query(`UPDATE peer_project_passes SET ready_at=clock_timestamp(),
      next_snapshot_at=CASE WHEN $2 THEN clock_timestamp() ELSE next_snapshot_at END WHERE site_id=$1`,[pass.site_id,snapshot]);
    const arrived=(id:string,title:string)=>until(async()=>(await titles()).some(row=>row.id===id && row.title===title) || undefined,title+' must arrive',45_000);
    assert.equal((await titles()).length,16);
    const {rows:[talk]}=await f.db.pool.query<{count:number}>(`SELECT count(*)::int AS count FROM issue_comments c JOIN peer_sync_bindings b ON b.issue_id=c.issue_id
      WHERE b.site_id=$1 AND b.remote_id=$2`,[pass.site_id,ids.story]);
    assert.equal(talk!.count,62,'31 comments, each with a reply');
    const now=String(Date.now());
    state.activeLists.push({id:'2100',name:'New season'});
    state.added=[task('86a1b2c4x',0,{name:'Count the returns',date_created:now,date_updated:now})];
    await wake();
    await arrived('86a1b2c4x','Count the returns');
    await settled(setupResult);
    // Created long ago: only a full reading finds it.
    state.added.push(task('86a1b2c4y',500,{name:'Old returns'}));
    await wake(true);
    await arrived('86a1b2c4y','Old returns');
  });

test('the comments of a quiet space are compared once and again only after an hour',async t=>{
  const setupResult=await clickUpSetup(t),{f,remote}=setupResult,{state}=remote;
  state.talk=20;
  await transfer(setupResult);
  const pass=await settled(setupResult);
  const due=()=>f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp(),next_audience_at=clock_timestamp() WHERE site_id=$1',[pass.site_id]);
  const compared=async()=>{
    const from=state.requests.length;
    await due();
    const wait=await until(async()=>(await f.db.pool.query<{minutes:number}>(`SELECT extract(epoch FROM next_audience_at-clock_timestamp())::float8/60 AS minutes
      FROM peer_project_passes WHERE site_id=$1 AND lease IS NULL AND next_audience_at>clock_timestamp() AND audience_binding IS NULL`,[pass.site_id])).rows[0],'the comments were not compared',10_000);
    return {minutes:wait.minutes,replies:state.requests.slice(from).filter(path=>path.endsWith('/reply')).length};
  };
  const quiet=await compared();
  assert.equal(quiet.replies,21,'one request for every thread');
  assert.ok(quiet.minutes>50,quiet.minutes+' minutes');
  state.talk=19;
  await compared();
  await until(async()=>(await f.db.pool.query(`SELECT FROM issue_comments c JOIN peer_sync_bindings b ON b.issue_id=c.issue_id
    WHERE b.site_id=$1`,[pass.site_id])).rowCount===40||undefined,'a deleted comment and its reply must leave Taskcup');
});

test('comments an issue cannot compare within the requests left are reported unconfirmed',async t=>{
  const setupResult=await clickUpSetup(t),{f,remote}=setupResult,{state}=remote;
  state.talk=20;
  await transfer(setupResult);
  const pass=await settled(setupResult);
  // A thread and its reply were deleted in ClickUp, and other work has taken the minute.
  state.talk=19;
  state.budget=6;
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp(),next_audience_at=clock_timestamp() WHERE site_id=$1',[pass.site_id]);
  await until(async()=>(await f.db.pool.query("SELECT FROM peer_project_reports WHERE site_id=$1 AND remote_id=$2 AND reason='unconfirmed-absence'",
    [pass.site_id,ids.story])).rowCount||undefined,'the comments that could not be compared must be reported',15_000);
  const {rows:[row]}=await f.db.pool.query<{state:string}>('SELECT state FROM peer_project_passes WHERE site_id=$1',[pass.site_id]);
  assert.equal(row!.state,'running');
});
