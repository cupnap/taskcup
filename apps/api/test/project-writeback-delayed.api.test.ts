import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncReportPage} from '@taskcup/shared';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {passFixture,sourceIssue} from './fixtures/project-sync-pass';
import {github,twoWay,WritingSource} from './fixtures/source-writeback';
import {until} from './fixtures/webhooks';

const {id,title:original}=sourceIssue(1),local='Dispatch cancelled',changed='Dispatch postponed';
type Transfer=Awaited<ReturnType<typeof twoWay>>;
const conflicts=async(f:Transfer)=>(await f.db.pool.query(`SELECT warning_codes FROM peer_project_reports
  WHERE remote_id=$1 AND reason='conflict'`,[id])).rows;

async function outage(t:TestContext,description=false) {
  const f=await twoWay(t);
  let down=true;
  f.source.failWrite=(_,patch)=>description && patch.title?new SourceFailure('invalid-response',undefined,'title:rejected')
    :down?new SourceFailure('retry'):undefined;
  const {descriptionVersion}=await (await f.request(f.admin,'/issues/SHOP-1')).json() as {descriptionVersion:number};
  await f.patch('/issues/SHOP-1',{title:local,...description&&{description:'Check seals',descriptionVersion}});
  await until(async()=>(await f.passRow())?.last_problem==='retry'||undefined,'no outage',20_000);
  await f.control('pause');
  down=false;
  return f;
}

async function label(f:Transfer) {
  const issue=f.source.issue;
  f.source.issue=number=>({...issue(number),labels:['urgent'],updated:new Date().toISOString()});
  f.source.changeItems=[f.source.issue(1)];
  await f.wake();
  await f.idle();
  assert.equal((await f.db.pool.query("SELECT FROM issues WHERE labels=ARRAY['urgent']")).rowCount,1);
}

for (const title of [original,'Dispatch confirmed']) test('undelivered title '+(title===original?'cancelled':'revised')+' before an unseen rename',async t=>{
  const f=await outage(t);
  await f.patch('/issues/SHOP-1',{title});
  f.source.remote.set(id,{title:changed,updated:new Date().toISOString()});
  await f.control('resume');
  await f.idle();
  await label(f);
  assert.deepEqual([f.source.patches,f.source.issue(1).title,(await f.issueRow()).title,await conflicts(f)],
    [[],changed,title===original?changed:title,title===original?[]:[{warning_codes:['title']}]]);
});

for (const way of ['disable-writeback','force-disconnect'] as const) for (const cancel of [true,false])
  test(way+' keeps labels incoming after '+(cancel?'cancellation':'an outage'),async t=>{
    const f=await outage(t);
    if (cancel) await f.patch('/issues/SHOP-1',{title:original});
    await f.control(way);
    await f.control('resume');
    await f.idle();
    await label(f);
    assert.deepEqual([(await f.issueRow()).title,f.source.patches,await conflicts(f)],[cancel?original:local,[],[]]);
    await f.control('enable-writeback');
    await f.idle();
    assert.deepEqual(f.source.patches.map(p=>p.title),cancel?[]:[local]);
  });

test('refused title survives an interrupted description write',async t=>{
  const f=await outage(t,true);
  f.source.remote.set(id,{title:changed,updated:new Date().toISOString()});
  await f.control('resume');
  await f.idle();
  await label(f);
  assert.deepEqual([(await f.issueRow()).title,f.source.issue(1).title,f.source.issue(1).description.text.trim(),await conflicts(f)],
    [local,changed,'Check seals',[{warning_codes:['title']}]]);
  assert.ok(await f.reported());
});

type ReportReader=Pick<Transfer,'path'|'selection'|'request'|'admin'>;
const reportPath=(f:ReportReader)=>f.path+'/report?remoteProject='+f.selection.remoteProject;
async function conflict(f:ReportReader) {
  const page=await (await f.request(f.admin,reportPath(f))).json() as ProjectSyncReportPage;
  return page.items.find(row=>row.reason==='conflict');
}

async function checkEdit(f:Transfer,edit:()=>Promise<void>) {
  const reads=f.source.reads.length;
  await edit();
  await until(()=>f.source.reads.length>reads||undefined,'the edit was not checked',20_000);
  await f.idle();
}

async function refresh(f:Transfer) {
  f.source.changeItems=[f.source.issue(1)];
  await f.wake();
  await f.idle();
  f.source.changeItems=[];
}

async function disputed(t:TestContext) {
  const f=await outage(t);
  f.source.remote.set(id,{title:changed});
  await f.control('resume');
  await f.idle();
  assert.deepEqual(await conflicts(f),[{warning_codes:['title']}]);
  return f;
}

test('a member fixing a typo without report access cannot replace a disputed title',async t=>{
  const f=await disputed(t);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[(await f.status())!.projectId,f.member.id]);
  assert.equal((await f.request(f.member,reportPath(f))).status,403);
  const title=local+'.';
  await checkEdit(f,async()=>{
    const res=await f.request(f.member,'/issues/SHOP-1','PATCH',{title});
    assert.equal(res.status,200,await res.text());
  });
  assert.deepEqual([f.source.patches,f.source.issue(1).title,(await f.issueRow()).title,(await conflict(f))?.sourceValues],
    [[],changed,title,{title:changed}]);
  await checkEdit(f,()=>f.describe('Check seals'));
  assert.deepEqual([f.source.issue(1).description.text.trim(),f.source.issue(1).title,await conflicts(f)],
    ['Check seals',changed,[{warning_codes:['title']}]]);
});

test('an automatic report refresh cannot authorize a manager to overwrite the next title',async t=>{
  const f=await disputed(t);
  assert.equal((await conflict(f))?.sourceValues?.title,changed);
  const title='Dispatch in June';
  f.source.remote.set(id,{title,updated:new Date().toISOString()});
  await refresh(f);
  await checkEdit(f,()=>f.patch('/issues/SHOP-1',{title:'Confirmed'}));
  assert.deepEqual([f.source.patches,f.source.issue(1).title,(await f.issueRow()).title,(await conflict(f))?.sourceValues],
    [[],title,'Confirmed',{title}]);
});

for (const side of ['source','Taskcup']) test('only matching titles clear a dispute from '+side+' and resume both directions',async t=>{
  const f=await disputed(t);
  await checkEdit(f,()=>f.patch('/issues/SHOP-1',{title:original}));
  assert.deepEqual([f.source.patches,(await f.issueRow()).title,await conflicts(f)],[[],original,[{warning_codes:['title']}]]);
  if (side==='source') {
    f.source.remote.set(id,{title:original});
    await refresh(f);
  } else await checkEdit(f,()=>f.patch('/issues/SHOP-1',{title:changed}));
  assert.deepEqual([f.source.patches,(await f.issueRow()).state,await conflicts(f)],[[],'synced',[]]);
  await checkEdit(f,()=>f.patch('/issues/SHOP-1',{title:'Confirmed'}));
  assert.deepEqual(f.source.patches.map(p=>p.title),['Confirmed']);
  f.source.remote.set(id,{title:'Shipped'});
  await refresh(f);
  assert.equal((await f.issueRow()).title,'Shipped');
});

test('the conflict report limits descriptions to 500 characters including the ellipsis',async t=>{
  const f=await outage(t,true);
  const prefix='📦'.repeat(499);
  f.source.remote.set(id,{markdown:prefix+' check the invoice'});
  await f.control('resume');
  await f.idle();
  assert.equal((await conflict(f))?.sourceValues?.description,prefix+'…');
  f.source.remote.set(id,{markdown:prefix+'!'});
  await refresh(f);
  assert.equal((await conflict(f))?.sourceValues?.description,prefix+'!');
});

test('an unread description disappears from the report even when its last value was public',async t=>{
  const f=await outage(t,true);
  f.source.remote.set(id,{markdown:'Check customs papers'});
  await f.control('resume');
  await f.idle();
  assert.equal((await conflict(f))?.sourceValues?.description,'Check customs papers');
  const issue=f.source.issue;
  f.source.issue=n=>({...issue(n),description:{text:'',warnings:[]},unread:['description']});
  await refresh(f);
  assert.ok((await conflict(f))?.warnings?.includes('description'));
  assert.equal((await conflict(f))?.sourceValues?.description,undefined);
});

test('a suspended conflict stays out of the report until writing resumes',async t=>{
  const f=await outage(t);
  f.source.remote.set(id,{title:changed});
  await f.control('resume');
  await f.idle();
  assert.equal((await conflicts(f)).length,1);
  await f.control('disable-writeback');
  assert.deepEqual(await conflicts(f),[]);
  f.source.remote.set(id,{title:'Unreported change'});
  await label(f);
  assert.deepEqual(await conflicts(f),[]);
  await f.patch('/issues/SHOP-1',{title:'Confirmed'});
  await f.control('enable-writeback');
  await f.idle();
  assert.deepEqual([f.source.patches,(await f.issueRow()).title,await conflicts(f)],[[],'Confirmed',[{warning_codes:['title']}]]);
});

test('a disputed date disappears from the report when the source makes it private',async t=>{
  const source=new WritingSource(1),issue=source.issue;
  source.capabilities.writableFields=['title','description','dueDate'];
  let dueDate='2026-03-10',hidden=false;
  source.issue=n=>({...issue(n),dueDate:hidden?null:dueDate,...hidden&&{privateValues:['dueDate' as const]}});
  const f=await passFixture(t,source,github);
  await f.start();
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  source.failWrite=()=>new SourceFailure('retry');
  const res=await f.request(f.admin,'/issues/SHOP-1','PATCH',{dueDate:'2026-03-15'});
  assert.equal(res.status,200,await res.text());
  await until(async()=>(await f.passRow())?.last_problem==='retry'||undefined,'no outage',20_000);
  await f.control('pause');
  dueDate='2026-03-20';
  await f.control('resume');
  await f.idle();
  assert.deepEqual((await conflict(f))?.sourceValues,{dueDate});
  hidden=true;
  source.changeItems=[source.issue(1)];
  await f.wake();
  await f.idle();
  assert.deepEqual((await conflict(f))?.warnings,['dueDate']);
  assert.equal((await conflict(f))?.sourceValues,undefined);
});
