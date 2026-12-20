import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {IssueExportJob} from '@taskcup/shared';
import {awaitExportJob,exportJobsPath} from './export-job-fixture';
import {closureFixture,optional,required} from './fixtures/project-field-closure';
import {until} from './fixtures/webhooks';
import {response} from './issues-fixture';

const all={'1:net':12.5,'1:gross':14,'2:net':99,'2:gross':99},entered={'2:net':99,'2:gross':99};
const closed=[{id:'field:gross',reason:'unlisted-field',names:null},{id:'field:net',reason:'unlisted-field',names:null}];

test('values the source could not give stay, required or not, edited or not, and the report names the fields',async t=>{
  const f=await closureFixture(t);
  f.source.changeItems=[1,2].map(number=>f.answer(number,{fields:{},unread:['net','gross']}));
  for (let round=0;round<3;round++) {await f.round();await f.later();}
  assert.deepEqual(await f.cells(),all);
  assert.deepEqual((await f.reports()).map(row=>[row.reason,row.names]),[['unread-field',['Вес нетто','Вес брутто']],['unread-field',['Вес нетто','Вес брутто']]]);
});

test('fields missing from one reading of the list stay, required or not, edited or not, also after failed readings',async t=>{
  const f=await closureFixture(t);
  f.state.environment={fields:[]};
  await f.round();
  assert.deepEqual(await f.cells(),all);
  await f.round();
  assert.deepEqual(await f.cells(),all,'a second reading right after the first one confirms nothing');
  await f.later();
  f.source.mode='offline';
  await f.wake();
  await until(async()=>(await f.passRow())?.last_problem==='retry'||undefined,'the source did not fail');
  assert.deepEqual(await f.cells(),all);
  f.state.environment={fields:[optional,required]};
  f.source.mode='up';
  await f.round();
  f.state.environment={fields:[]};
  await f.round();
  assert.deepEqual([await f.cells(),await f.reports()],[all,[]],'the fields were listed in between');
});

test('fields the source closes by name lose their transferred values at once, required or not, and keep the entered ones',async t=>{
  const f=await closureFixture(t);
  f.state.environment={fields:[{...optional,readable:false},{...required,readable:false}]};
  await f.round();
  assert.deepEqual([await f.cells(),await f.reports()],[entered,closed]);
});

test('fields missing from two readings minutes apart are hidden, and lose their transferred values a day later',async t=>{
  const f=await closureFixture(t);
  f.state.environment={fields:[]};
  await f.round();
  await f.later();
  await f.round();
  assert.deepEqual([await f.cells(),await f.stored(),await f.reports()],[{},all,closed]);
  f.state.environment={fields:[optional,required]};
  await f.round();
  assert.deepEqual([await f.cells(),await f.reports()],[all,[]],'a list that was not complete has cost nothing');
  await f.round();
  f.state.environment={fields:[]};
  await f.round();
  await f.later();
  await f.round();
  await f.later(25);
  await f.round();
  assert.deepEqual([await f.cells(),await f.reports()],[entered,closed]);
  f.source.changeItems=[f.answer(1,{fields:{}}),f.answer(2,{fields:{}})];
  await f.round();
  assert.deepEqual([await f.cells(),await f.reports()],[entered,closed],'an issue read after that has nothing to tell about them');
  f.state.environment={fields:[optional,required]};
  f.source.changeItems=[f.answer(1)];
  await f.round();
  assert.deepEqual([await f.cells(),await f.reports()],[all,[]],'fields listed again bring their values again');
});

test('fields missing from the list while an issue still brings their values are not closed until that issue comes without them',async t=>{
  const f=await closureFixture(t);
  f.state.environment={fields:[]};
  f.source.changeItems=[f.answer(1,{fields:{net:13,gross:14}})];
  for (let round=0;round<3;round++) {await f.round();await f.later();}
  f.source.changeItems=[];
  for (let round=0;round<3;round++) {await f.round();await f.later();}
  const partial=closed.map(row=>({...row,reason:'partial-list'}));
  assert.deepEqual([await f.cells(),await f.reports()],[{...all,'1:net':13},partial]);
  f.source.changeItems=[f.answer(2,{fields:{}})];
  for (let round=0;round<2;round++) {await f.round();await f.later();}
  assert.deepEqual((await f.reports()).filter(row=>row.reason!=='unmapped'),partial,'an issue that never showed them after that says nothing');
  f.source.changeItems=[f.answer(1,{fields:{}})];
  await f.round();
  assert.deepEqual(await f.cells(),{...all,'1:net':13},'the reading starts over');
  f.source.changeItems=[];
  await f.later();
  await f.round();
  assert.deepEqual([await f.cells(),(await f.reports()).filter(row=>row.reason!=='unmapped')],[{},closed]);
});

test('a value that comes with the second incomplete list, or any time later, opens its field again',async t=>{
  const f=await closureFixture(t);
  f.state.environment={fields:[]};
  await f.round();
  await f.later();
  f.source.changeItems=[f.answer(1,{fields:{net:13}})];
  await f.round();
  const open={'1:net':13,'2:net':99};
  assert.deepEqual(await f.cells(),open,'the value came in the reading that would have closed the field');
  f.source.changeItems=[f.answer(2,{fields:{gross:15}})];
  await f.round();
  assert.deepEqual(await f.cells(),{...open,'1:gross':14,'2:gross':99});
  assert.deepEqual((await f.reports()).filter(row=>row.reason!=='unmapped').map(row=>row.reason),['partial-list','partial-list']);
});

test('a finished export with the values of a closed field can no longer be downloaded, and a new one can',async t=>{
  const f=await closureFixture(t);
  const key=(await f.db.pool.query<{key:string}>(`SELECT p.key||'-1' AS key FROM projects p JOIN issues i ON i.project_id=p.id
    JOIN peer_sync_bindings b ON b.issue_id=i.id LIMIT 1`)).rows[0]!.key;
  const create=async()=>{
    const job=await response<IssueExportJob>(await f.request(f.admin,exportJobsPath,'POST',{q:'key = '+key,format:'json',fields:'all'}),202);
    assert.equal((await awaitExportJob(f,f.admin,job)).state,'completed');
    return job;
  };
  const download=(job:IssueExportJob)=>f.request(f.admin,exportJobsPath+'/'+job.id+'/file');
  const before=await create(),text=await (await download(before)).text();
  assert.match(text,/12\.5/u);
  f.state.environment={fields:[{...optional,readable:false},required]};
  await f.round();
  const refused=await response<{error:{code:string}}>(await download(before),409);
  assert.equal(refused.error.code,'EXPORT_ACCESS_CHANGED');
  const after=await create(),next=await download(after);
  assert.equal(next.status,200);
  const body=await next.text();
  assert.doesNotMatch(body,/12\.5/u);
  assert.match(body,/14/u);
  f.state.environment={fields:[]};
  await f.round();
  await f.later();
  await f.round();
  assert.equal((await download(after)).status,409,'a hidden field closes the files that hold it');
  const {rows:[gross]}=await f.db.pool.query<{id:string}>("SELECT local_id AS id FROM peer_project_environment_refs WHERE kind='field' AND remote_id='gross'");
  assert.ok(text.includes(gross!.id));
  const bare=await (await download(await create())).text();
  assert.ok(!bare.includes(gross!.id) && !/:14\b/u.test(bare),'a new file has no such field');
});
