import {peerFixedSiteBases} from '@taskcup/shared';
import assert from 'node:assert/strict';
import {refill,upgrade} from './fixtures/project-recovery';
import {test} from 'node:test';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {created,passFixture} from './fixtures/project-sync-pass';
import {github,WritingSource} from './fixtures/source-writeback';
import {until} from './fixtures/webhooks';

const later='2025-02-01T10:00:00.000Z';
const note=(id:string,text:string)=>({id,kind:'comment' as const,body:{text,warnings:[]},created,updated:created,author:null,restricted:false});
const time=(id:string,seconds:number)=>({...note(id,'Counting'),kind:'worklog' as const,started:created,seconds});
const file={id:'74-1',kind:'attachment' as const,name:'count.txt',mediaType:'text/plain',size:3,created,updated:created,author:null};
const yt={...github,provider:'gitlab'};
type Fixture=Awaited<ReturnType<typeof passFixture<WritingSource>>>;
const bodies=async(f:Fixture)=>(await f.db.pool.query("SELECT body FROM issue_comments WHERE visibility_kind='public' ORDER BY body")).rows.map(r=>r.body);
async function snapshot(f:Fixture) {
  await f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=now(),ready_at=now()');
  await f.idle();
}

async function drain(f:Fixture) {
  for (let turn=0;turn<3;turn++) {
    await refill(f);
    await f.db.pool.query('UPDATE peer_project_recovery_pages SET retry_at=now() WHERE attempts>0');
    await f.wake();
    await f.idle();
  }
}

function withComments(tasks:number,pageSize=2) {
  const source=new WritingSource(tasks,pageSize),base=source.issue;
  source.issue=n=>({...base(n),comments:1});
  return source;
}

test('upgrade restores skipped comments after writeback was disabled',async t=>{
  const source=withComments(1);
  const f=await passFixture(t,source,yt);
  await f.start();
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('disable-writeback');
  await f.idle();
  await f.db.pool.query(await upgrade());
  source.detailsByKind.comment=[note('4-1','Packed')];
  await snapshot(f);
  await drain(f);
  await snapshot(f);
  assert.deepEqual(await bodies(f),['Packed']);
});

test('upgrade restores the first comment despite an inbound conflict',async t=>{
  const source=withComments(1);
  const f=await passFixture(t,source,yt);
  await f.start();
  await f.idle();
  await f.db.pool.query("UPDATE issues SET title='Local' WHERE id IN (SELECT issue_id FROM peer_sync_bindings)");
  await f.db.pool.query("UPDATE peer_sync_bindings SET state='field-conflict'");
  await f.db.pool.query(await upgrade());
  source.detailsByKind.comment=[note('4-1','Packed')];
  await snapshot(f);
  await drain(f);
  await snapshot(f);
  assert.deepEqual(await bodies(f),['Packed']);
});

for (const when of ['snapshot','reading'] as const) test('recovery of an issue archived during the '+when+' resumes after unarchiving',async t=>{
  const source=withComments(1);
  const f=await passFixture(t,source,yt);
  await f.start();
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('pause');
  await f.db.pool.query(await upgrade());
  source.detailsByKind.comment=[note('4-1','Packed')];
  const archive=(on:boolean)=>f.db.pool.query('UPDATE issues SET archived_at=CASE WHEN $1 THEN now() END WHERE id IN (SELECT issue_id FROM peer_sync_bindings)',[on]);
  if (when==='snapshot') await archive(true);
  else await f.db.pool.query(`INSERT INTO peer_project_recovery_limits(source_site_id,next_at)
    VALUES($1,now()+interval '1 hour')`,[f.site.id]);
  await f.control('resume');
  await f.idle();
  if (when==='reading') {
    await archive(true);
    await drain(f);
  }
  await drain(f);
  await archive(false);
  await snapshot(f);
  await drain(f);
  await snapshot(f);
  assert.deepEqual(await bodies(f),['Packed']);
});

test('recovery yields to a live reading and does not duplicate or lose an edited comment',async t=>{
  const source=new WritingSource(1),base=source.issue;
  let stamp:string|undefined;
  source.issue=n=>({...base(n),comments:8,...stamp&&{updated:stamp}});
  const f=await passFixture(t,source,yt);
  await f.start();
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('pause');
  await f.db.pool.query(await upgrade());
  source.detailsByKind.comment=Array.from({length:8},(_,i)=>note(String(i+1),'Box '+i));
  await f.control('resume');
  await f.idle();
  assert.equal((await bodies(f)).length,5);
  source.detailsByKind.comment[0]={...note('1','Box 0 revised'),updated:later};
  stamp=later;source.changeItems=[source.issue(1)];
  await f.wake();
  await f.idle();
  await drain(f);
  await drain(f);
  assert.deepEqual(await bodies(f),['Box 0 revised',...Array.from({length:7},(_,i)=>'Box '+(i+1))]);
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
});

test('a rescanning source finishes recovery without polling hot',async t=>{
  const source=withComments(3);
  source.capabilities.changes='rescan';
  const f=await passFixture(t,source,yt);
  await f.start();
  const settled=async()=>{await until(async()=>{const p=await f.passRow();return p && !p.lease && p.remaining>10?p:undefined;},'not idle',20_000);};
  await settled();
  await f.control('enable-writeback');await settled();
  await f.control('pause');
  await f.db.pool.query(await upgrade());
  source.detailsByKind.comment=[note('4-1','Packed')];
  source.calls=[];
  await f.control('resume');await settled();
  for (let i=0;i<3;i++) {
    await refill(f);
    await f.wake();
    await settled();
  }
  assert.equal((await bodies(f)).length,3);
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
  const calls=source.calls.length;
  await new Promise(r=>setTimeout(r,4000));
  assert.equal(source.calls.length,calls);
});

test('a worklog and a file removed in the source are withdrawn while a refused title waits',async t=>{
  const source=new WritingSource(1),base=source.issue;
  let counts={worklogs:1,attachments:1},stamp=created;
  source.issue=n=>({...base(n),...counts,updated:stamp});
  const f=await passFixture(t,source,yt);
  await f.db.pool.query('UPDATE worklog_settings SET enabled=true WHERE singleton');
  source.detailsByKind={worklog:[time('w1',600)],attachment:[file]};
  await f.start();
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  source.failWrite=()=>new SourceFailure('write-denied');
  assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Local'})).status,200);
  await until(async()=>(await f.status())?.problems.find(p=>p.reason==='write-denied'),'missing refusal');
  await f.idle();
  assert.equal((await f.db.pool.query('SELECT FROM peer_sync_items')).rowCount,2);
  counts={worklogs:0,attachments:0};stamp=later;source.detailsByKind={};
  source.changeItems=[source.issue(1)];
  await f.wake();
  await f.idle();
  assert.equal((await f.db.pool.query('SELECT FROM peer_sync_items')).rowCount,0);
  assert.equal((await f.db.pool.query('SELECT FROM worklog_entries')).rowCount,0);
  assert.equal((await f.db.pool.query('SELECT FROM issue_attachments WHERE issue_id IS NOT NULL')).rowCount,0);
});

test('source changes still arrive while recovery reading keeps being rate limited',async t=>{
  const source=new WritingSource(2),base=source.issue;
  source.issue=n=>({...base(n),comments:n===1?1:0});
  const f=await passFixture(t,source,yt);
  await f.start();
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('pause');
  await f.db.pool.query(await upgrade());
  source.before=async op=>{if (op==='comment') throw new SourceFailure('retry',60_000);};
  source.calls=[];
  await f.control('resume');
  await until(async()=>source.calls.some(c=>c.operation==='comment')||undefined,'recovery did not start');
  await until(async()=>((await f.passRow())?.remaining??0)>50||undefined,'source cooldown was ignored');
  const requests=source.calls.length;
  await f.wake();
  await new Promise(resolve=>setTimeout(resolve,500));
  assert.equal(source.calls.length,requests);
  // Advance the shared Retry-After clock. The recovery budget must stay on its own, longer delay.
  await f.db.pool.query('UPDATE peer_project_source_cooldowns SET retry_at=now()');
  source.remote.set(base(2).id,{title:'Renamed in source',updated:later});
  source.changeItems=[source.issue(2)];
  for (let i=0;i<4;i++) {
    await until(async()=>{const p=await f.passRow();return p && !p.lease?p:undefined;},'busy');
    await f.wake();
    await new Promise(r=>setTimeout(r,1500));
  }
  assert.equal((await f.rows())[1]?.title,'Renamed in source');
  assert.equal(source.calls.filter(c=>c.operation==='comment').length,1);
  const {rows:[page]}=await f.db.pool.query('SELECT retry_at>now() AS waiting FROM peer_project_recovery_pages');
  assert.ok(page.waiting,'the failed page must keep its own delay beyond the source pause');
});

test('recovery uses the documented ClickUp allowance without reading empty kinds',async t=>{
  const source=withComments(70,35);
  const f=await passFixture(t,source,{...github,baseUrl:peerFixedSiteBases.clickup,provider:'clickup'});
  await f.start();
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('pause');
  await f.db.pool.query(await upgrade());
  source.detailsByKind.comment=[note('4-1','Packed')];
  source.calls=[];
  await f.control('resume');
  await f.idle();
  await drain(f);
  assert.equal((await bodies(f)).length,70);
  assert.ok(!source.calls.some(c=>['attachment','worklog'].includes(c.operation)));
});

test('paused recovery reports remaining work and allows ordinary disconnect',async t=>{
  const source=withComments(8,8);
  const f=await passFixture(t,source,yt);
  await f.start();
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('pause');
  await f.db.pool.query(await upgrade());
  source.detailsByKind.comment=[note('4-1','Packed')];
  await f.control('resume');
  await f.idle();
  const status=await f.control('pause');
  const result=await f.control('disconnect');
  assert.equal(result.pass?.state,'disconnected');
  assert.equal(status.pass?.recoveryRemaining,3);
  assert.ok(result.pass?.problems.some(p=>p.reason==='pending-at-disconnect'));
});

test('zero totals go straight to withdrawal checks for legacy files and time',async t=>{
  const source=Object.assign(new WritingSource(1),{
    async hiddenDetailIds(_project:unknown,_issue:unknown,kind:string,ids:string[]) {
      assert.equal(kind,'worklog');
      return new Set(ids);
    },
  });
  const f=await passFixture(t,source,yt);
  await f.db.pool.query('UPDATE worklog_settings SET enabled=true WHERE singleton');
  await f.start();
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  // On 1.3 the issue already has the newer zero totals, but its old copies still exist.
  source.detailsByKind={worklog:[time('140-1',600)],attachment:[file]};
  await f.db.pool.query(`INSERT INTO peer_project_detail_pages(site_id,binding_id,kind)
    SELECT site_id,id,unnest(ARRAY['worklog','attachment']) FROM peer_sync_bindings`);
  await f.wake();
  await f.idle();
  assert.equal((await f.db.pool.query('SELECT FROM peer_sync_items')).rowCount,2);
  await f.control('pause');
  await f.db.pool.query(await upgrade());
  source.detailsByKind={};
  source.calls=[];
  await f.control('resume');
  await f.idle();
  assert.equal((await f.db.pool.query('SELECT FROM worklog_entries')).rowCount,0);
  assert.equal((await f.db.pool.query('SELECT FROM issue_attachments WHERE issue_id IS NOT NULL')).rowCount,0);
  assert.equal((await f.db.pool.query('SELECT FROM peer_sync_items')).rowCount,0);
  assert.deepEqual(source.calls.filter(c=>['worklog','attachment'].includes(c.operation)),
    [{operation:'attachment',cursor:null}],'only the mandatory file absence check needs a list request');
});

test('a retry without Retry-After stays in recovery and yields to history and live changes',async t=>{
  const source=withComments(1);
  const f=await passFixture(t,source,yt);
  await f.start();
  await f.idle();
  await f.control('pause');
  await f.db.pool.query(await upgrade());
  source.calls=[];
  Object.assign(source,{async history() {
    source.calls.push({operation:'history',cursor:null});
    return {items:[],next:null};
  }});
  source.before=async operation=>{
    if (operation==='comment') throw new SourceFailure('retry');
  };
  await f.control('resume');
  await f.idle();
  const calls=source.calls.map(c=>c.operation);
  assert.ok(calls.indexOf('changes')>=0 && calls.indexOf('changes')<calls.indexOf('comment'),calls.join(','));
  assert.ok(calls.indexOf('history')>=0 && calls.indexOf('history')<calls.indexOf('comment'),calls.join(','));
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_detail_retries')).rowCount,0);
  assert.equal((await f.status())?.recoveryRemaining,1);
  source.before=async()=>{};
  source.detailsByKind.comment=[note('4-1','Packed')];
  await drain(f);
  assert.deepEqual(await bodies(f),['Packed']);
});
