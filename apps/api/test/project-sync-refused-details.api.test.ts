import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {SourceFailure,type SourceItem} from '../src/modules/peer-sync/project-source';
import {DetailedSource,elapse,ordered,prepared,recover,upgrade} from './fixtures/project-recovery';

type Asked={operation:string};
const refuse=(source:DetailedSource,kind:SourceItem['kind'],refused:(id:string)=>boolean)=>{
  const read=source.details.bind(source);
  source.details=async(project,issue,wanted,page)=>{
    const answer=await read(project,issue,wanted,page);
    if (wanted===kind && refused(issue.id)) throw new SourceFailure('unavailable');
    return answer;
  };
};
const problems=async(f:Awaited<ReturnType<typeof prepared>>)=>(await f.status())!.problems.filter(p=>!['missing-priority','unmapped'].includes(p.reason));
const anotherToken=async(f:Awaited<ReturnType<typeof prepared>>)=>{
  const {rows:[config]}=await f.db.pool.query('SELECT version FROM peer_sync_configurations WHERE site_id=$1',[f.site.id]);
  const res=await f.request(f.admin,'/projects/'+f.main.id+'/peer-sites/'+f.site.id+'/sync','PUT',{version:config.version,enabled:false,actorId:null,
    syncComments:true,syncAttachments:true,syncWorklogs:true,statuses:[],credential:{kind:'token',token:'another'}});
  assert.equal(res.status,200,await res.text());
};
const worklogs=(calls:Asked[])=>calls.filter(call=>call.operation.startsWith('worklog')).length;

// The token reads the issues but not the time spent on them, as a Redmine role without that permission.
for (const mode of ['the first transfer','recovery']) test('time the token may not read takes one line of the report during '+mode+' and is asked for once a day',async t=>{
  const source=new DetailedSource(8,8);
  let hidden=true;
  if (mode==='the first transfer') refuse(source,'worklog',()=>hidden);
  const f=await prepared(t,source,{comments:1,worklogs:1});
  if (mode==='recovery') {
    await f.control('pause');
    await f.db.pool.query(await upgrade());
    source.ready=true;
    source.calls=[];
    refuse(source,'worklog',()=>hidden);
    await f.control('resume');
    await f.idle();
    await elapse(f,0.5,8);
    assert.equal(worklogs(source.calls),8,'every issue is asked once');
    assert.equal((await f.db.pool.query('SELECT FROM issue_comments')).rowCount,8,'the other kinds do not wait');
  }
  assert.deepEqual(await problems(f),[{reason:'details-refused',count:1}]);
  source.calls=[];
  await elapse(f,60,20);
  assert.equal(worklogs(source.calls),0,'asked again on the same day');
  await elapse(f,60,52);
  assert.ok(worklogs(source.calls)>=8 && worklogs(source.calls)<=24,'asked '+worklogs(source.calls)+' times in three days');
  hidden=false;
  source.calls=[];
  await anotherToken(f);
  await elapse(f,0.5,4);
  assert.equal(new Set(source.calls.filter(call=>call.operation.startsWith('worklog')).map(call=>call.operation)).size,8,'a new token asks at once');
  assert.deepEqual(await problems(f),[]);
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
});

test('one issue that refuses its time neither holds the others nor loses its line of the report',async t=>{
  const source=new DetailedSource(8,8);
  const f=await prepared(t,source,{worklogs:1});
  await f.control('pause');
  await f.db.pool.query(await upgrade());
  source.ready=true;
  source.calls=[];
  refuse(source,'worklog',id=>id==='30003' || id==='30006');
  await f.control('resume');
  await f.idle();
  await elapse(f,0.5,8);
  assert.equal(new Set(source.calls.filter(call=>call.operation.startsWith('worklog')).map(call=>call.operation)).size,8);
  assert.deepEqual(await problems(f),[{reason:'details-refused',count:1}]);
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,2);
});

test('an issue hidden together with its details is still reported as unavailable',async t=>{
  const source=new DetailedSource(2,2);
  const f=await prepared(t,source,{worklogs:1});
  await f.control('pause');
  await f.db.pool.query(await upgrade());
  source.ready=true;
  refuse(source,'worklog',id=>id==='30001');
  const read=source.readIssue.bind(source);
  source.readIssue=async(project,issue)=>{
    if (issue.id==='30001') throw new SourceFailure('unavailable');
    return read(project,issue);
  };
  await f.control('resume');
  await f.idle();
  await elapse(f,0.5,3);
  assert.deepEqual(await problems(f),[{reason:'unavailable',count:1}]);
  assert.equal((await f.rows())[0]?.state,'remote-unavailable');
});

// Issues are asked in the order of their rows; the source refuses the time of those the test picks.
async function closedFor(t:TestContext,count:number,closed:(position:number)=>boolean) {
  const source=new DetailedSource(count,50);
  const f=await prepared(t,source,{worklogs:1},'redmine');
  const ids=await ordered(f),refused=new Set(ids.filter((_id,position)=>closed(position)));
  const asked=()=>new Set(source.calls.filter(call=>call.operation.startsWith('worklog')).map(call=>call.operation.split(':')[1]!));
  const waiting=async()=>(await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount;
  refuse(source,'worklog',id=>refused.has(id));
  source.calls=[];
  await recover(f);
  await f.idle();
  return {f,source,ids,refused,asked,waiting};
}
for (const closed of [3,10]) test(closed+' issues in a row that refuse their time hold none of the others',async t=>{
  const {f,asked,waiting}=await closedFor(t,20,position=>position<closed);
  await elapse(f,0.5);
  assert.equal(asked().size,20);
  assert.equal(await waiting(),closed);
  assert.deepEqual(await problems(f),[{reason:'details-refused',count:1}]);
});

test('once an issue has answered, any number of refusals stays with their own issues',async t=>{
  const {f,asked,waiting}=await closedFor(t,30,position=>position>0 && position<27);
  await elapse(f,0.5,2);
  assert.equal(asked().size,30);
  assert.equal(await waiting(),26);
});

test('time closed to the token is asked of at most twenty issues a day, each day of others',async t=>{
  const {f,source,asked}=await closedFor(t,50,()=>true);
  const seen=new Set<string>();
  for (const expected of [20,40,50]) {
    await elapse(f,0.5,4);
    await elapse(f,60,22);
    assert.ok(worklogs(source.calls)<=20,'asked '+worklogs(source.calls)+' times in a day');
    for (const id of asked()) seen.add(id);
    assert.equal(seen.size,expected);
    assert.deepEqual(await problems(f),[{reason:'details-refused',count:1}]);
    source.calls=[];
    await elapse(f,120);
  }
});

test('the first answer opens a closed kind at once, and a new token closes it on its own refusals',async t=>{
  const {f,source,ids,refused,asked,waiting}=await closedFor(t,60,position=>position<25);
  await elapse(f,0.5,2);
  assert.equal(asked().size,20);
  const answering=source.issue(Number(ids[59])-30_000);
  source.changeItems=[{...answering,title:'Changed at the source',updated:new Date().toISOString()}];
  await elapse(f,0.5);
  source.changeItems=[];
  await elapse(f,0.5,2);
  assert.equal(asked().size,60);
  assert.equal(await waiting(),25);
  for (const id of ids) refused.add(id);
  source.calls=[];
  await anotherToken(f);
  await elapse(f,0.5,4);
  assert.equal(worklogs(source.calls),20);
});
