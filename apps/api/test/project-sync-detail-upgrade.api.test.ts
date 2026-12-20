import assert from 'node:assert/strict';
import {DetailedSource,elapse,prepared,refill,upgrade} from './fixtures/project-recovery';
import {test} from 'node:test';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {sourceWritebackProviders} from '@taskcup/shared';
import {created,passFixture} from './fixtures/project-sync-pass';
import {github,WritingSource} from './fixtures/source-writeback';
import {until} from './fixtures/webhooks';

type F=Awaited<ReturnType<typeof prepared>>;

for (const disable of [false,true]) test('upgrade recovers unchanged details once in bounded groups '+(disable?'after disabling writeback':'behind local writes'),async t=>{
  // The old reader saw these counts and recorded the issue hash but saved no public details.
  const source=new WritingSource(9,4),base=source.issue;
  source.issue=n=>({...base(n),comments:n<9?1:0,attachments:n===1?1:0,worklogs:n===1?1:0});
  const f=await passFixture(t,source,{...github,provider:'gitlab'});
  await f.start();
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('pause');
  await f.db.pool.query(await upgrade());
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_detail_pages')).rowCount,0,'migration does not fan out across bindings');
  const item={created,updated:created,author:null,restricted:false,body:{text:'Packed',warnings:[]}};
  source.detailsByKind={comment:[{...item,id:'4-1',kind:'comment'}],
    worklog:[{...item,id:'140-1',kind:'worklog',seconds:1200,started:created}],
    attachment:[{created,updated:created,author:null,kind:'attachment',id:'74-1',name:'count.txt',size:3,mediaType:'text/plain'}]};
  if (disable) await f.control('disable-writeback');
  source.calls=[];
  const snapshot=()=>f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=now(),ready_at=now()');
  await snapshot();
  await f.control('resume');
  await f.idle();
  const receipts=async()=>(await f.db.pool.query('SELECT kind FROM peer_sync_items ORDER BY kind')).rows.map(row=>row.kind);
  const first=(await receipts()).length;
  assert.ok(first>0 && first<=5,'one recovery window should import 1 to 5 details, got '+first);
  await f.wake();
  await f.idle();
  assert.equal((await receipts()).length,first,'waking the pass must not replenish the recovery budget');
  if (!disable) {
    assert.equal((await f.request(f.admin,'/issues/SHOP-9','PATCH',{title:'Ready'})).status,200);
    await until(async()=>source.patches.find(p=>p.title==='Ready'),'title write waited for the backlog');
    await f.idle();
    assert.equal((await receipts()).length,first);
  }
  for (let turn=0;turn<2;turn++) {
    await refill(f);
    await f.wake();
    await f.idle();
  }
  assert.deepEqual(await receipts(),['attachment',...Array<string>(8).fill('comment'),'worklog']);
  await snapshot();
  await f.idle();
  assert.equal(source.calls.filter(call=>call.operation==='worklog').length,1,'no empty kinds or repeated recovery');
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
});

// 1.3.0 left details out where it wrote to the source, and took less than they have from these sources.
const revised:Record<string,('worklog'|'attachment')[]>={asana:['attachment'],'azure-devops':['attachment'],clickup:['worklog','attachment'],
  linear:['attachment'],redmine:['worklog'],youtrack:['worklog']};
const needed=(provider:string,direction:string)=>!provider.startsWith('jira-') && (direction==='both' || provider in revised);
for (const provider of [...sourceWritebackProviders,'jira-cloud','jira-data-center']) for (const direction of ['inbound','both'])
  test('upgrade '+(needed(provider,direction)?'rereads the details of '+provider+' '+direction+' passes once':'reads nothing for '+provider+' '+direction+' passes'),async t=>{
    const f=await passFixture(t,new WritingSource(1),github);
    await f.start();
    await f.idle();
    await f.control('pause');
    await f.db.pool.query('UPDATE peer_sites SET provider=$1',[provider]);
    await f.db.pool.query('UPDATE peer_project_passes SET direction=$1',[direction]);
    await f.db.pool.query(await upgrade(false));
    f.source.calls=[];
    await f.control('resume');
    await f.idle();
    const snapshots=needed(provider,direction)?1:0;
    assert.equal(f.source.calls.filter(c=>c.operation==='issues').length,snapshots);
    assert.equal('details' in (await f.passRow())!.checkpoint,!provider.startsWith('jira-'));
    await f.wake();
    await f.idle();
    assert.equal(f.source.calls.filter(c=>c.operation==='issues').length,snapshots);
  });

// Three issues, each with a page of every kind. The counts are what the source is asked for besides its usual polls.
const everything={issues:1,comment:3,worklog:3,attachment:3};
async function editOneWay(f:F) {
  assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Counted'})).status,200);
  await until(async()=>(await f.rows()).some(row=>row.state==='field-conflict')||undefined,'the edit was not noticed');
}
const upgrades:[string,string,Record<string,number>,(f:F)=>Promise<unknown>][]=[
  ...Object.entries(revised).map(([provider,kinds]):(typeof upgrades)[number]=>
    [provider+' read one way',provider,{issues:1,...Object.fromEntries(kinds.map(kind=>[kind,3]))},async()=>undefined]),
  ['another source read one way','gitlab',{},async()=>undefined],
  ['another source read one way, with one issue edited in Taskcup,','gitlab',{issue:1,comment:1,worklog:1,attachment:1},editOneWay],
  ['YouTrack read one way, with one issue edited in Taskcup,','youtrack',{issues:1,issue:1,comment:1,worklog:3,attachment:1},editOneWay],
  ['a source that takes Taskcup edits','gitlab',everything,f=>f.control('enable-writeback')],
  ['a source that took a Taskcup edit before','gitlab',everything,async f=>{
    await f.control('enable-writeback');
    assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Counted'})).status,200);
    await until(()=>f.source.patches.length||undefined,'the edit was not sent');
    await f.idle();
    await f.control('disable-writeback');
  }],
  ['a source that refused a Taskcup edit before','gitlab',everything,async f=>{
    f.source.failWrite=()=>new SourceFailure('write-denied');
    await f.control('enable-writeback');
    assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Counted'})).status,200);
    await until(async()=>(await f.status())!.problems.some(p=>p.reason==='write-denied')||undefined,'the edit was not refused');
    await f.idle();
    await f.control('disable-writeback');
  }],
];
for (const [title,provider,expected,before] of upgrades) test('the upgrade asks '+title+' only for what 1.3.0 missed',async t=>{
  const source=new DetailedSource(3,3),base=source.issue;
  source.issue=n=>({...base(n),worklogs:1});
  const f=await prepared(t,source,{comments:1,attachments:1},provider);
  await before(f);
  await f.control('pause');
  await f.db.pool.query(await upgrade(false));
  source.calls=[];
  const read=source.readIssue.bind(source);
  source.readIssue=async(project,issue)=>{
    source.calls.push({operation:'issue:'+issue.id,cursor:null});
    return read(project,issue);
  };
  await f.control('resume');
  await f.idle();
  await elapse(f,0.5,6);
  const asked:Record<string,number>={};
  for (const {operation} of source.calls) {
    const kind=operation.split(':')[0]!;
    if (kind!=='changes') asked[kind]=(asked[kind]??0)+1;
  }
  assert.deepEqual(asked,expected);
});

test('the upgrade asks about an issue edited in Taskcup only for the details the source counts on it',async t=>{
  const f=await prepared(t,new DetailedSource(2,2),{comments:1},'gitlab');
  await editOneWay(f);
  await f.control('pause');
  await f.db.pool.query(await upgrade(false));
  f.source.ready=true;
  f.source.calls=[];
  await f.control('resume');
  await f.idle();
  await elapse(f,0.5,4);
  assert.deepEqual(f.source.calls.filter(c=>c.operation!=='changes').map(c=>c.operation),['comment:30001']);
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
});

for (const gone of [false,true]) test('the upgrade brings the first comment that 1.3.0 skipped on an issue edited in Taskcup'+(gone?', once its source shows the issue again':''),async t=>{
  const f=await prepared(t,new DetailedSource(3,3),{comments:1},'gitlab');
  await editOneWay(f);
  await f.control('pause');
  if (gone) await f.db.pool.query("UPDATE peer_sync_bindings SET state='remote-unavailable' WHERE state='field-conflict'");
  await f.db.pool.query(await upgrade(false));
  f.source.ready=true;
  f.source.calls=[];
  await f.control('resume');
  await f.idle();
  await elapse(f,0.5,4);
  if (gone) {
    assert.deepEqual(f.source.calls.filter(c=>c.operation!=='changes'),[]);
    await f.db.pool.query("UPDATE peer_sync_bindings SET state='field-conflict' WHERE state='remote-unavailable'");
    await elapse(f,0.5,2);
  }
  assert.deepEqual((await f.db.pool.query('SELECT i.number,i.title,c.body FROM issue_comments c JOIN issues i ON i.id=c.issue_id')).rows,
    [{number:1,title:'Counted',body:'Box 30001'}]);
});

test('upgrade limits pages of a long discussion and resumes at the saved cursor',async t=>{
  const source=new WritingSource(1),base=source.issue;
  source.issue=n=>({...base(n),comments:8});
  const f=await passFixture(t,source,github);
  await f.start();
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('pause');
  await f.db.pool.query(await upgrade());
  source.calls=[];
  source.detailsByKind.comment=Array.from({length:8},(_,index)=>({id:String(index+1),created,updated:created,
    author:null,restricted:false,body:{text:'Box '+index,warnings:[]},kind:'comment'}));
  await f.control('resume');
  await f.idle();
  const pages=()=>source.calls.filter(c=>c.operation==='comment').map(c=>c.cursor);
  assert.deepEqual(pages(),[null,'1','2','3','4']);
  await f.control('pause');
  await refill(f);
  await f.control('resume');
  await f.idle();
  assert.deepEqual(pages(),[null,'1','2','3','4','5','6','7']);
  assert.equal((await f.db.pool.query('SELECT FROM issue_comments')).rowCount,8);
});

test('enabling writeback after a legacy inbound conflict recovers its missed first comment',async t=>{
  const source=new WritingSource(1),base=source.issue;
  source.issue=n=>({...base(n),comments:1});
  const f=await passFixture(t,source,github);
  await f.start();
  await f.idle();
  // Before the upgrade the inbound audit recorded the current hash without scheduling the first comment.
  await f.db.pool.query("UPDATE issues SET title='Local' WHERE id IN (SELECT issue_id FROM peer_sync_bindings)");
  await f.db.pool.query("UPDATE peer_sync_bindings SET state='field-conflict'");
  await f.db.pool.query(await upgrade());
  source.detailsByKind.comment=[{kind:'comment',id:'17',created,updated:created,restricted:false,author:null,body:{text:'Packed',warnings:[]}}];
  source.failWrite=()=>new SourceFailure('write-denied');
  source.changeItems=[source.issue(1)];
  await f.control('enable-writeback');
  await f.idle();
  assert.deepEqual((await f.db.pool.query('SELECT body FROM issue_comments')).rows,[{body:'Packed'}]);
  assert.equal((await f.rows())[0]?.title,'Local');
  assert.equal(source.writes,1);
});
