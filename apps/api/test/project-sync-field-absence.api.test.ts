import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {closureFixture,optional,required} from './fixtures/project-field-closure';
import {changeIssue,later,next,reported} from './fixtures/project-sync-github';
import type {sourceIssue} from './fixtures/project-sync-pass';
import {publicTransfer} from './fixtures/project-sync-github-public';
import {until} from './fixtures/webhooks';
import {response} from './issues-fixture';

type Shared=Awaited<ReturnType<typeof publicTransfer>>;
const closes:Record<string,(state:Shared['state'])=>void>={
  'fields that left the list of a Project':state=>{
    const gone=new Set(['PVTF_note','PVTIF_sprint']),board=state.boards[0]!;
    board.fields=board.fields.filter(field=>!gone.has(field.id));
    for (const item of Object.values(state.items).flat()) item.values=item.values.filter(row=>!gone.has((row.field as {id:string}).id));
  },
  'a Project that left the list':state=>{state.boards=[];state.items={};},
};
for (const [name,close] of Object.entries(closes)) test(name+' close nothing until a second reading minutes later confirms it',async t=>{
  const {result,state,row,exposed,edit}=await publicTransfer(t),{projectId}=result;
  for (const text of ['Edited in Taskcup','Remote receipt','Signed by the shift']) await edit(1,text);
  const shown=async()=>({history:await exposed(/Remote receipt/u),values:await exposed(/Seal checked/u),catalogue:(await exposed(/Roadmap: Note/u)).filter(page=>page!=='history'),
    sprints:await exposed(/Rollout window|Audit window/u),...await row<{planned:number}>(`SELECT count(*)::int AS planned FROM issues i
      JOIN board_sprints s ON s.id=i.board_sprint_id WHERE i.project_id=$1`,projectId)});
  const before=await shown();
  assert.deepEqual(before,{history:['history'],values:['issues','export'],catalogue:['catalogue','suggestions'],sprints:['issues','export','sprints'],planned:1});
  const listed=structuredClone({boards:state.boards,items:state.items});
  close(state);
  await next(result);
  await next(result);
  assert.deepEqual(await shown(),before,'one reading, or two in a row, close nothing');
  await later(result);
  Object.assign(state,structuredClone(listed));
  await next(result);
  assert.deepEqual([await shown(),await reported(result,'unlisted-field','kept-locally')],[before,[]],'listed again in between');
  close(state);
  await changeIssue(result);
  assert.deepEqual(await shown(),before,'the count starts over, also for an issue that changed');
  await later(result);
  await next(result);
  const closed={history:[],values:[],catalogue:[],sprints:[],planned:1};
  assert.deepEqual(await shown(),closed);
  Object.assign(state,structuredClone(listed));
  await next(result);
  assert.deepEqual(await shown(),before,'a closing that was not one has cost nothing');
  close(state);
  await next(result);
  await later(result);
  await next(result);
  await later(result,25);
  await next(result);
  assert.deepEqual(await shown(),{...closed,catalogue:before.catalogue},'after a day the field returns with the value entered in Taskcup');
  assert.match(await exposed(/Signed by the shift/u).then(String),/issues/u);
});

test('a Project that cannot be read between two readings neither closes nor forgets its fields',async t=>{
  const {result,state,exposed}=await publicTransfer(t);
  closes['a Project that left the list']!(state);
  await next(result);
  await later(result);
  state.closedProject=true;
  await next(result);
  assert.deepEqual(await exposed(/Seal checked/u),['issues','export']);
  assert.deepEqual(await exposed(/Rollout window|Audit window/u),['issues','export','sprints']);
  state.closedProject=false;
  await next(result);
  assert.deepEqual(await exposed(/Seal checked|Rollout window|Audit window/u),[]);
});

// Issues whose history shows a value from the source, as the edit of the first issue left it.
async function withIssues(t:TestContext,count:number) {
  const f=await closureFixture(t);
  const {rows:[first]}=await f.db.pool.query<{site:string;id:string;key:string;field:string}>(`SELECT b.site_id AS site,i.id,
    p.key||'-'||i.number AS key,r.local_id AS field FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id JOIN projects p ON p.id=i.project_id
    JOIN peer_project_environment_refs r ON r.site_id=b.site_id AND r.remote_id='net' WHERE i.number=1`);
  for (const net of [20,12.5]) await response(await f.request(f.admin,'/issues/'+first!.key,'PATCH',{extensions:{customFields:{[first!.field]:net}}}),200);
  await f.control('pause');
  // Only what the transfer stored tells that the last value of these entries came from the source.
  await f.db.pool.query(`WITH entry AS (SELECT * FROM issue_history WHERE issue_id=$1 AND field='customFields.'||$2::text ORDER BY created_at DESC LIMIT 1),
    added AS (INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id)
      SELECT project_id,n,'Поставка '||n,type_id,status_id,priority_id,author_id FROM issues,generate_series(101,100+$3::int) n WHERE id=$1 RETURNING id,number),
    paired AS (INSERT INTO peer_sync_bindings(site_id,issue_id,remote_key,remote_id,initial,state)
      SELECT $4,id,'SHOP-'||number,(30000+number)::text,'remote','synced' FROM added RETURNING id,issue_id),
    noted AS (INSERT INTO peer_project_environment_values(binding_id,kind,baseline) SELECT id,'fields',jsonb_build_object($2::text,12.5) FROM paired),
    held AS (INSERT INTO customfield_values(issue_id,field_id,value,number_value) SELECT issue_id,$2::uuid,'12.5',12.5 FROM paired)
    INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value) SELECT added.id,entry.actor_id,entry.field,entry.old_value,entry.new_value FROM added,entry`,
  [first!.id,first!.field,count,first!.site]);
  const left=async()=>(await f.db.pool.query<{history:number;values:number}>(`SELECT (SELECT count(*)::int FROM issue_history WHERE new_value::text LIKE '%12.5%') AS history,
    (SELECT count(*)::int FROM customfield_values WHERE value='12.5') AS values`)).rows[0]!;
  // The connection fails once a portion is gone.
  const breakOff=()=>{f.source.before=async()=>{if ((await left()).values<=count) f.source.mode='offline';};};
  const stopped=()=>until(async()=>(await f.passRow())?.last_problem==='retry'||undefined,'the source did not fail');
  return {...f,left,breakOff,stopped};
}

test('a field with values entered here stays hidden while the source values leave it, however long that takes',async t=>{
  const f=await withIssues(t,1_050),whole=1_051;
  assert.deepEqual(await f.left(),{history:whole,values:whole});
  f.state.environment={fields:[{...optional,readable:false},required]};
  f.breakOff();
  await f.control('resume');
  await f.stopped();
  const {history,values}=await f.left();
  assert.ok(values>0 && values<whole,'values left: '+values);
  assert.equal(history,values,'history goes with the values');
  assert.deepEqual(Object.keys(await f.cells()).filter(cell=>cell.endsWith(':net')),[],'nothing shows between two portions');
  f.source.before=async()=>{};
  f.source.mode='up';
  await f.wake();
  await until(async()=>(await f.cells())['2:net']===99||undefined,'the field did not return');
  assert.deepEqual([await f.left(),await f.cells()],[{history:0,values:0},{'1:gross':14,'2:net':99,'2:gross':99}]);
});

test('a field that returns halfway stops losing the values of its source',async t=>{
  const f=await withIssues(t,1_050);
  f.state.environment={fields:[{...optional,readable:false},required]};
  f.breakOff();
  await f.control('resume');
  await f.stopped();
  f.state.environment={fields:[optional,required]};
  f.source.before=async()=>{};
  f.source.mode='up';
  const {values}=await f.left();
  await f.wake();
  await until(async()=>(await f.cells())['2:net']===99||undefined,'the field did not return');
  assert.ok((await f.left()).values>=values,'the values left are there to stay');
});

const hiddenParts=async(f:Awaited<ReturnType<typeof closureFixture>>)=>Object.keys(await f.cells()).filter(cell=>cell.endsWith(':net'));
test('a reading that could not see the closed field takes no values away, and a pause halfway shows none',async t=>{
  const f=await withIssues(t,1_050);
  f.state.environment={fields:[{...optional,readable:false},required]};
  f.breakOff();
  await f.control('resume');
  await f.stopped();
  const halfway=await f.left();
  f.state.environment={fields:[required],incomplete:[{name:'Склад'}]};
  f.source.before=async()=>{};
  f.source.mode='up';
  await f.wake();
  await until(async()=>(await f.db.pool.query("SELECT FROM peer_project_passes WHERE environment->'incomplete'->0 IS NOT NULL")).rowCount||undefined,'the source was not read');
  await f.control('pause');
  assert.deepEqual([await f.left(),await hiddenParts(f)],[halfway,[]]);
});

test('a day without a reading that shows the list takes no values away',async t=>{
  const f=await closureFixture(t),before=await f.stored();
  f.state.environment={fields:[required]};
  f.source.issue=number=>f.answer(number,{fields:{gross:14}}) as ReturnType<typeof sourceIssue>;
  await f.round();
  await f.later();
  await f.round();
  await f.later(25);
  f.state.environment={fields:[required],incomplete:[{name:'Склад'}]};
  await f.round();
  assert.deepEqual([await f.stored(),await hiddenParts(f)],[before,[]]);
  f.state.environment={fields:[required]};
  await f.round();
  assert.deepEqual([(await f.stored())['1:net'],await hiddenParts(f)],[undefined,['2:net']]);
});

test('a field missing from a reading before a long pause and from the next one is hidden, and loses nothing until a day after that',async t=>{
  const f=await closureFixture(t),before=await f.stored();
  f.state.environment={fields:[required]};
  f.source.issue=number=>f.answer(number,{fields:{gross:14}}) as ReturnType<typeof sourceIssue>;
  await f.round();
  await f.control('pause');
  await f.later(25);
  await f.control('resume');
  await f.idle();
  assert.deepEqual([await f.stored(),await hiddenParts(f)],[before,[]]);
  await f.later(25);
  await f.round();
  assert.deepEqual([(await f.stored())['1:net'],await hiddenParts(f)],[undefined,['2:net']]);
});
