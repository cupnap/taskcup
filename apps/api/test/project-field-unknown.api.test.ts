import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {CustomFieldDefinition,IssueOptions} from '@taskcup/shared';
import {publishWorkflow} from './fixtures/closed-fields';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {closureFixture,optional,required} from './fixtures/project-field-closure';
import {until} from './fixtures/webhooks';
import {response} from './issues-fixture';

// The source gives the net weight 12.5 to SHOP-1; in SHOP-2 it was changed to 99 here. The transition is forbidden for 12.5.
async function fixture(t:TestContext) {
  const f=await closureFixture(t);
  const {rows:[row]}=await f.db.pool.query<{project:string;net:string}>(`SELECT s.project_id AS project,r.local_id AS net FROM peer_project_environment_refs r
    JOIN peer_sites s ON s.id=r.site_id WHERE r.remote_id='net'`);
  const {project,net}=row!,mainPath='/projects/'+project;
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member') ON CONFLICT DO NOTHING",[project,f.member.id]);
  await f.db.pool.query('UPDATE customfield_definitions SET required=false');
  const {done}=await publishWorkflow({...f,mainPath},(live,ids)=>{for (const flow of live.workflows) for (const edge of flow.transitions)
    if (edge.to===ids.done) edge.conditions=[{kind:'field-value',field:net,value:12.5,negate:true}];});
  const {statuses}=await response<IssueOptions>(await f.request(f.admin,mainPath+'/issue-options'),200),elsewhere=statuses.find(({id})=>id!==done)!.id;
  // What a member is told who finishes the issue, and what becomes of the issue: it returns to where it was.
  const finish=async(key:string)=>{
    const reply=await f.request(f.member,'/issues/'+key,'PATCH',{statusId:done});
    if (!reply.ok) return (await reply.json() as {error:{code:string}}).error.code;
    await response(await f.request(f.admin,'/issues/'+key,'PATCH',{statusId:elsewhere}),200);
    return 'finished';
  };
  const read=(...items:ReturnType<typeof f.answer>[])=>{f.source.changeItems=items;return f.round();};
  const visible=async()=>(await response<{items:CustomFieldDefinition[]}>(await f.request(f.admin,mainPath+'/custom-fields'),200)).items.some(({id})=>id===net);
  const closed=()=>{f.state.environment={fields:[{...optional,readable:false},required]};};
  const listed=()=>{f.state.environment={fields:[optional,required]};};
  const unlisted=()=>{f.state.environment={fields:[required]};};
  const older=(seen="now()+interval '1 hour'")=>f.db.pool.query(`INSERT INTO cluster_nodes(release,state,seen_at) VALUES('1.3.0','ready',${seen})`);
  const gone=()=>f.db.pool.query("UPDATE cluster_nodes SET seen_at=now()-interval '1 minute' WHERE release='1.3.0'");
  // As 1.3.0 leaves an issue it reads while the field is not in its list: the value is gone and the receipt says the source gave none.
  const emptiedByOlder=async(number:number)=>{
    await f.db.pool.query('DELETE FROM customfield_values v USING issues i WHERE i.id=v.issue_id AND i.number=$1 AND v.field_id=$2',[number,net]);
    await f.db.pool.query(`UPDATE peer_project_environment_values s SET baseline=s.baseline||jsonb_build_object($1::text,null) FROM peer_sync_bindings b
      JOIN issues i ON i.id=b.issue_id WHERE s.binding_id=b.id AND s.kind='fields' AND i.number=$2`,[net,number]);
  };
  // Only the values the source gave are left, so the closed field is hidden with all of them.
  const onlySource=()=>f.db.pool.query("UPDATE customfield_values SET value='12.5',number_value=12.5 WHERE value='99' AND field_id=$1",[net]);
  const created=async()=>(await response<{key:string}>(await f.request(f.member,mainPath+'/issues','POST',{title:'Поставка со своего склада'}),201)).key;
  return {...f,project,net,mainPath,finish,read,visible,closed,listed,unlisted,older,gone,emptiedByOlder,onlySource,created};
}
const waits='WORKFLOW_FIELD_CLOSED',forbidden='ISSUE_TRANSITION_UNAVAILABLE';

test('a ban holds once the values of the source are gone and the field is shown with the entered ones, until the source answers',async t=>{
  const f=await fixture(t);
  assert.deepEqual([await f.finish('SHOP-1'),await f.finish('SHOP-2')],[forbidden,'finished']);
  f.closed();
  await f.round();
  assert.deepEqual([await f.visible(),await f.cells()],[true,{'1:gross':14,'2:gross':99,'2:net':99}]);
  assert.deepEqual([await f.finish('SHOP-1'),await f.finish('SHOP-2')],[waits,'finished']);
  f.listed();
  await f.read(f.answer(1,{fields:{net:null,gross:14}}));
  assert.equal(await f.finish('SHOP-1'),'finished','the source says that the field is empty');
});

test('a ban holds for an issue that arrives while the field is hidden, and after it is shown until the issue is read',async t=>{
  const f=await fixture(t);
  f.unlisted();
  await f.round();
  await f.read(f.answer(3,{fields:{gross:15}}));
  assert.deepEqual([await f.visible(),await f.finish('SHOP-3')],[true,waits],'a field that just left the list');
  await f.later();
  await f.read(f.answer(4,{fields:{gross:15}}));
  assert.deepEqual([await f.visible(),await f.finish('SHOP-1'),await f.finish('SHOP-3'),await f.finish('SHOP-4')],[false,waits,waits,waits]);
  Object.assign(f.source,{count:4,issue:(number:number)=>f.answer(number,{fields:{gross:15},unread:['net']})});
  f.listed();
  await f.read();
  assert.deepEqual([await f.visible(),await f.finish('SHOP-3'),await f.finish('SHOP-4')],[true,waits,waits],'nobody has read their values yet');
  await f.read(f.answer(3,{fields:{net:7,gross:15}}),f.answer(4,{fields:{net:12.5,gross:15}}));
  assert.deepEqual([await f.finish('SHOP-3'),await f.finish('SHOP-4')],['finished',forbidden]);
});

test('an issue without a value before its field closed has an empty one',async t=>{
  const f=await fixture(t);
  await f.read(f.answer(3,{fields:{net:null,gross:15}}));
  f.closed();
  await f.round();
  assert.equal(await f.finish('SHOP-3'),'finished');
});

for (const [how,close] of Object.entries({'by name':'closed','by leaving it out':'unlisted'} as const)) test('a field is hidden only after the last replica of another release is gone: closed '+how,async t=>{
  const f=await fixture(t);
  await f.older();
  f[close]();
  for (let reading=0;reading<3;reading++) {
    await f.round();
    await f.later();
    assert.deepEqual([await f.visible(),(await f.db.pool.query('SELECT FROM customfield_withdrawals')).rowCount],[true,0],'reading '+reading);
  }
  assert.equal((await f.cells())['2:net'],99);
  await f.gone();
  await f.round();
  assert.notEqual((await f.db.pool.query('SELECT FROM customfield_withdrawals')).rowCount,0);
  assert.deepEqual([await f.finish('SHOP-1'),await f.finish('SHOP-2')],[waits,'finished']);
});

test('values an earlier release took out of a closed field are not empty ones',async t=>{
  const f=await fixture(t);
  f.closed();
  // As 1.3.0 leaves it: the list is stored with the closed field, and its values went as the issues were read.
  await f.db.pool.query("UPDATE peer_project_passes SET environment=jsonb_set(environment,'{fields}',$1)",[JSON.stringify(f.state.environment.fields)]);
  await f.db.pool.query('DELETE FROM customfield_values WHERE field_id=$1 AND value=$2',[f.net,'12.5']);
  await f.db.pool.query("UPDATE peer_project_environment_values SET baseline=baseline||jsonb_build_object($1::text,null) WHERE kind='fields'",[f.net]);
  await f.round();
  assert.deepEqual([await f.finish('SHOP-1'),await f.finish('SHOP-2')],[waits,'finished']);
});

test('a ban holds where pair synchronization takes the values out issue by issue',async t=>{
  const f=await fixture(t);
  Object.assign(f.source.capabilities,{writeBack:'pairs'});
  f.closed();
  await f.read(f.answer(1,{fields:{gross:14}}),f.answer(3,{fields:{gross:15}}));
  assert.equal((await f.cells())['1:net'],undefined);
  assert.deepEqual([await f.finish('SHOP-1'),await f.finish('SHOP-2'),await f.finish('SHOP-3')],[waits,'finished',waits]);
});

// SHOP-3 arrived without the value. Then it gets one, and SHOP-4 and SHOP-5 arrive, while the source does not give its list of fields.
async function waiting(t:TestContext) {
  const f=await fixture(t);
  await f.read(f.answer(3,{fields:{net:null,gross:15}}));
  assert.equal(await f.finish('SHOP-3'),'finished');
  const listing=f.source.environment;
  f.source.environment=async()=>{throw new SourceFailure('retry',60_000);};
  f.source.changeItems=[f.answer(3,{fields:{net:12.5,gross:15}}),f.answer(4,{fields:{net:12.5,gross:15}}),f.answer(5,{fields:{net:null,gross:15}})];
  await f.wake();
  await until(async()=>{
    const pass=await f.passRow();
    return (await f.rows()).length===5 && pass && !pass.lease && pass.remaining>30 || undefined;
  },'the transfer does not wait',20_000);
  const outcomes=async()=>[await f.finish('SHOP-3'),await f.finish('SHOP-4'),await f.finish('SHOP-5')];
  const answered=async()=>{f.source.environment=listing;await f.round();};
  return {...f,outcomes,answered};
}

test('a value that waits for the list of fields is unknown to a ban, not empty',async t=>{
  const f=await waiting(t);
  assert.deepEqual(await f.outcomes(),[waits,waits,waits]);
  await f.answered();
  assert.deepEqual(await f.outcomes(),[forbidden,forbidden,'finished']);
  assert.equal((await f.db.pool.query('SELECT FROM customfield_unknown_values')).rowCount,0);
});

for (const [how,close] of Object.entries({'by name':'closed','by leaving it out':'unlisted'} as const))
  test('a value that waited while its field was closed stays unknown: closed '+how,async t=>{
    const f=await waiting(t);
    f[close]();
    f.source.changeItems=[3,4,5].map(number=>f.answer(number,{fields:{gross:15}}));
    await f.answered();
    assert.deepEqual(await f.outcomes(),[waits,waits,waits]);
    const cells=await f.cells();
    assert.deepEqual([cells['3:net'],cells['4:net'],cells['5:net'],cells['4:gross']],[undefined,undefined,undefined,15]);
    f.listed();
    await f.read(f.answer(3,{fields:{net:7,gross:15}}),f.answer(4,{fields:{net:12.5,gross:15}}),f.answer(5,{fields:{net:null,gross:15}}));
    assert.deepEqual(await f.outcomes(),['finished',forbidden,'finished']);
  });

// Nobody could fill the hidden field in an issue created here, and no source will ever give its value: shown again, it is empty.
// A transferred issue waits for its source only while the connection works: an ended one will not answer either.
test('an issue that arrived while the field was hidden is empty once an administrator shows the field again after the connection ended',async t=>{
  const f=await fixture(t);
  await f.onlySource();
  f.closed();
  await f.round();
  await f.read(f.answer(3,{fields:{gross:15}}));
  const key=await f.created();
  await f.db.pool.query("UPDATE peer_project_passes SET state='disconnected'");
  await response(await f.request(f.admin,f.mainPath+'/custom-fields/'+f.net+'/show-again','POST'),200);
  assert.deepEqual([await f.visible(),await f.finish(key),await f.finish('SHOP-3')],[true,'finished','finished']);
});

test('an issue created in Taskcup while the source hid the field is empty once the source shows it again, a transferred one waits for the source',async t=>{
  const f=await fixture(t);
  await f.onlySource();
  f.closed();
  await f.round();
  await f.read(f.answer(3,{fields:{gross:15}}));
  const key=await f.created();
  assert.deepEqual([await f.finish(key),await f.finish('SHOP-3')],[waits,waits]);
  Object.assign(f.source,{count:3,issue:(number:number)=>f.answer(number,{fields:{gross:15},unread:['net']})});
  f.listed();
  await f.read();
  assert.deepEqual([await f.visible(),await f.finish(key),await f.finish('SHOP-3')],[true,'finished',waits]);
  await f.read(f.answer(3,{fields:{net:12.5,gross:15}}));
  assert.equal(await f.finish('SHOP-3'),forbidden);
});

// 1.3.0 empties a field that is not in its list as it reads each issue. Values it emptied are unknown once the field is hidden.
test('a field missing from the list while another release worked stays suspect after that release is gone',async t=>{
  const f=await fixture(t);
  f.source.issue=number=>f.answer(number,{fields:{gross:14}}) as ReturnType<typeof f.source.issue>;
  f.unlisted();
  await f.round();
  await f.older();
  await f.round();
  await f.emptiedByOlder(1);
  await f.gone();
  for (const hours of [1,25]) {await f.later(hours);await f.round();}
  assert.deepEqual([await f.visible(),await f.finish('SHOP-1'),await f.finish('SHOP-2')],[true,waits,'finished']);
});

test('a field an issue answered for while another release worked stays suspect when that issue falls silent',async t=>{
  const f=await fixture(t);
  f.source.issue=number=>f.answer(number,{fields:{gross:14}}) as ReturnType<typeof f.source.issue>;
  f.unlisted();
  await f.round();
  await f.older();
  await f.read(f.answer(1));
  const absence=async()=>(await f.db.pool.query<{absence:string}>("SELECT absence FROM peer_project_environment_refs WHERE remote_id='net'")).rows[0]!.absence;
  assert.equal(await absence(),'answered');
  await f.emptiedByOlder(1);
  await f.gone();
  await f.read(f.answer(1,{fields:{gross:14}}));
  for (const hours of [1,25]) {await f.later(hours);await f.round();}
  assert.deepEqual([await f.visible(),await f.finish('SHOP-1'),await f.finish('SHOP-2')],[true,waits,'finished']);
});
