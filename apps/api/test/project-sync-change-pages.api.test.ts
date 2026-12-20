import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SourceFailure,type SourceIssue} from '../src/modules/peer-sync/project-source';
import type {SourceEnvironment,SourceField,SourceFieldValue} from '../src/modules/peer-sync/project-environment';
import {notePause} from '../src/modules/peer-sync/providers/source-pause';
import {passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

const retitled=(number:number,title:string):SourceIssue=>({...sourceIssue(number),title,updated:'2021-12-18T09:00:00.000Z'});
const gate={id:'customfield_7',name:'Loading gate',kind:'text',global:true} as const;

class Warehouse extends PassSource {
  catalogue:SourceEnvironment={};
  async environment() {
    this.calls.push({operation:'environment',cursor:null});
    await this.before('environment',null);
    return structuredClone(this.catalogue);
  }
  refreshEnvironmentOnEmptyDelta=async()=>{
    this.calls.push({operation:'light environment',cursor:null});
    return undefined;
  };
}
async function caughtUp(...[t,source]:[Parameters<typeof passFixture>[0],Warehouse]) {
  const f=await passFixture(t,source);
  await f.start();
  await f.idle();
  source.calls.length=0;
  const operations=()=>source.calls.map(call=>call.operation);
  const titles=async()=>(await f.rows()).map(row=>row.title);
  return {...f,operations,titles};
}

test('a page of changes is stored before the source is asked for anything else',async t=>{
  const source=new Warehouse(),f=await caughtUp(t,source);
  source.changeItems=[retitled(1,'Receive by Friday')];
  let shown:string[]=[];
  source.before=async operation=>{if (operation==='environment') shown=await f.titles();};
  await f.wake();
  await until(async()=>f.operations().includes('environment') || undefined,'the catalogue was not read',15_000);
  await f.idle();
  assert.equal(shown[0],'Receive by Friday');
  assert.deepEqual(f.operations(),['changes','environment']);
});

test('the page stays when the next request is refused, and is not read again after the wait',async t=>{
  const source=new Warehouse(),f=await caughtUp(t,source);
  source.changeItems=[retitled(1,'Receive by Friday')];
  source.before=async operation=>{if (operation==='environment') throw new SourceFailure('retry',60_000);};
  await f.wake();
  await until(async()=>{
    const pass=await f.passRow();
    return f.operations().includes('environment') && pass && !pass.lease && pass.remaining>30 || undefined;
  },'the transfer does not wait',15_000);
  assert.equal((await f.titles())[0],'Receive by Friday');
  source.before=async()=>{};
  await f.wake();
  await f.idle();
  assert.deepEqual(f.operations(),['changes','environment','environment']);
});

test('after an answer that asks to wait nothing else is requested until the wait is over',async t=>{
  const source=new Warehouse(),f=await caughtUp(t,source);
  source.changeItems=[retitled(1,'Receive by Friday')];
  source.before=async operation=>{if (operation==='changes') notePause({'retry-after':'60'});};
  await f.wake();
  await until(async()=>{
    const pass=await f.passRow();
    return f.operations().length && pass && !pass.lease && pass.remaining>30 || undefined;
  },'the transfer does not wait',15_000);
  assert.equal((await f.titles())[0],'Receive by Friday');
  assert.deepEqual(f.operations(),['changes']);
  // Without changes the pause counts too, and the catalogue is still read after it.
  source.before=async()=>{};
  await f.wake();
  await f.idle();
  assert.deepEqual(f.operations(),['changes','environment']);
  source.changeItems=[];
  source.calls.length=0;
  source.before=async operation=>{if (operation==='changes') notePause({'retry-after':'60'});};
  await f.wake();
  await until(async()=>((await f.passRow())?.remaining??0)>30 || undefined,'the transfer does not wait',15_000);
  assert.deepEqual(f.operations(),['changes']);
  source.before=async()=>{};
  await f.wake();
  await f.idle();
  assert.deepEqual(f.operations(),['changes','light environment']);
});

test('a value waits until the source confirms that its field is still open',async t=>{
  const source=new Warehouse(2);
  source.catalogue={fields:[gate]};
  const f=await caughtUp(t,source);
  const values=async()=>(await f.db.pool.query<{value:unknown}>(`SELECT v.value FROM customfield_values v JOIN customfield_definitions c ON c.id=v.field_id WHERE c.name=$1`,
    [gate.name])).rows.map(row=>row.value);
  const send=(title:string,value:string)=>{
    // PostgreSQL has no place for the character in the value of the second issue.
    source.changeItems=[[1,value],[2,'North \u0000 gate']].map(([number,text])=>
      ({...retitled(Number(number),title) as ReturnType<typeof sourceIssue>,environment:{fields:{[gate.id]:text!}}}));
  };
  let shown:unknown[]=[];
  source.before=async operation=>{if (operation==='environment') shown=[(await f.titles())[0],...await values()];};
  send('Receive by Friday','North');
  await f.wake();
  await until(async()=>(await values()).length || undefined,'the value did not arrive',15_000);
  await f.idle();
  assert.deepEqual(shown,['Receive by Friday']);
  assert.deepEqual(f.operations(),['changes','environment'],'the changes are not read again for it');
  const before=await values();
  assert.deepEqual(before,['North']);
  const {rows:reports}=await f.db.pool.query<{reason:string}>("SELECT reason FROM peer_project_reports WHERE remote_id='30002' AND reason<>'missing-priority'");
  assert.deepEqual(reports.map(row=>row.reason),['unmapped'],'the value that cannot be stored is reported');
  source.catalogue={fields:[{...gate,readable:false,unverified:true}]};
  send('Receive by Monday','Closed gate');
  await f.wake();
  await until(async()=>(await f.titles())[0]==='Receive by Monday' || undefined,'the change did not arrive',15_000);
  await f.idle();
  assert.deepEqual(shown,['Receive by Monday',...before]);
  assert.deepEqual(await values(),before);
});

test('changes are read once more when they came with a new field, and the value arrives',async t=>{
  const source=new Warehouse(),f=await caughtUp(t,source);
  source.catalogue={fields:[gate]};
  source.changeItems=[{...retitled(1,'Receive by Friday') as ReturnType<typeof sourceIssue>,environment:{fields:{[gate.id]:'North'}}}];
  await f.wake();
  await until(async()=>f.operations().filter(name=>name==='changes').length>1 || undefined,'the changes were not read again',15_000);
  await f.idle();
  assert.deepEqual(f.operations(),['changes','environment','changes']);
  const {rows}=await f.db.pool.query<{value:unknown}>(`SELECT v.value FROM customfield_values v JOIN customfield_definitions c ON c.id=v.field_id
    JOIN issues i ON i.id=v.issue_id WHERE c.name=$1 AND i.title='Receive by Friday'`,[gate.name]);
  assert.deepEqual(rows.map(row=>row.value),['North']);
});

// The value came with the old catalogue, and the new one is all that says what becomes of it: the source lists the issue once.
const south={id:'opt-2',name:'South'},dock:SourceField={id:'customfield_8',name:'Dock',kind:'single',global:true,options:[{id:'opt-1',name:'North'},south]};
const recatalogued:[name:string,before:SourceEnvironment['fields'],after:SourceEnvironment['fields'],value:SourceFieldValue,expected:string[]][]=[
  ['its field has another name',[gate],[{...gate,name:'Renamed gate'}],'North',['North']],
  ['its field has one more option',[dock],[{...dock,options:[...dock.options!,{id:'opt-3',name:'East'}]}],{id:'opt-3',name:'East'},['East']],
  ['its option has another name',[dock],[{...dock,options:[{id:'opt-1',name:'North gate'},south]}],{id:'opt-1',name:'North'},['North gate']],
  ['another field was added',[gate],[gate,{...gate,id:'customfield_9',name:'Seal'}],'North',['North']],
  ['its field was closed and renamed',[gate],[{...gate,name:'Closed gate',readable:false}],'North',[]],
  ['its field is gone',[gate,dock],[dock],'North',[]],
];
for (const [name,before,after,value,expected] of recatalogued) test('a value that waits is matched with the new catalogue when '+name,async t=>{
  const source=new Warehouse(1);
  source.catalogue={fields:before!};
  const f=await caughtUp(t,source);
  const field=value===null || typeof value!=='object'?gate.id:dock.id;
  const changed={...retitled(1,'Receive by Friday') as ReturnType<typeof sourceIssue>,environment:{fields:{[field]:value}}};
  source.changeItems=[changed];
  source.issue=()=>changed;
  source.catalogue={fields:after!};
  source.before=async operation=>{if (operation==='environment') source.changeItems=[];};
  await f.wake();
  await f.idle();
  assert.equal((await f.titles())[0],'Receive by Friday');
  assert.deepEqual((await f.passRow())?.checkpoint,{page:null,watermark:'checkpoint-2'});
  const {rows}=await f.db.pool.query<{shown:string}>(`SELECT coalesce(o.value->>'name',v.value#>>'{}') AS shown FROM customfield_values v
    JOIN customfield_definitions d ON d.id=v.field_id LEFT JOIN customfield_contexts c ON c.field_id=d.id
    LEFT JOIN LATERAL jsonb_array_elements(coalesce(c.options,d.options)) o ON o.value->>'id'=v.value#>>'{}'`);
  assert.deepEqual(rows.map(row=>row.shown),expected);
});

test('an issue the source lists on every read does not make the transfer read without a rest',async t=>{
  const source=new Warehouse(),f=await caughtUp(t,Object.assign(source,{history:async(_project:unknown,issues:{id:string}[])=>{
    source.calls.push({operation:'history',cursor:null});
    return {items:[],next:null,visibleFields:Object.fromEntries(issues.map(issue=>[issue.id,['title']]))};
  }}));
  source.catalogue={fields:[gate]};
  source.changeItems=[retitled(1,'Receive by Friday')];
  await f.wake();
  await until(async()=>f.operations().filter(name=>name==='history').length===2 || undefined,'the history was not read',15_000);
  await f.idle();
  assert.deepEqual(f.operations(),['changes','environment','history','changes','history']);
});

test('comments of changed issues are checked after the page is stored',async t=>{
  const source=new Warehouse();
  source.withDetails=true;
  source.detailsByKind.comment=[{kind:'comment',id:'c1',author:{id:'user-137',name:'Warehouse operator',active:true},body:{text:'Gate code 4417',warnings:[]},
    created:'2021-12-17T22:13:11.000Z',updated:'2021-12-17T22:13:11.000Z',restricted:false}];
  const checked:string[][]=[];
  const f=await caughtUp(t,Object.assign(source,{publicComments:async(ids:string[])=>{
    checked.push(ids);
    return source.calls.some(call=>call.operation==='changes') && (await f.titles())[0]==='Receive by Friday'?new Set<string>():new Set(ids);
  }}));
  const comments=async()=>(await f.db.pool.query("SELECT FROM peer_sync_items WHERE kind='comment'")).rowCount;
  assert.equal(await comments(),1);
  source.changeItems=[{...retitled(1,'Receive by Friday') as ReturnType<typeof sourceIssue>,comments:1}];
  source.detailsByKind.comment=[];
  await f.wake();
  await until(async()=>await comments()===0 || undefined,'the closed comment is still shown',15_000);
});

test('a source kept in pairs, as Jira is, still receives the catalogue and the page together, in the same order of requests',async t=>{
  const source=new Warehouse();
  source.capabilities={changes:'cursor',webhooks:false,writeBack:'pairs'};
  const f=await caughtUp(t,source);
  source.catalogue={fields:[gate]};
  source.changeItems=[retitled(1,'Receive by Friday')];
  let shown:string[]=[];
  source.before=async operation=>{if (operation==='environment') shown=await f.titles();};
  await f.wake();
  await until(async()=>(await f.titles())[0]==='Receive by Friday' || undefined,'the changes did not arrive',15_000);
  await f.idle();
  assert.equal(shown[0],'Поставка 1');
  assert.deepEqual(f.operations(),['changes','environment','changes']);
});

// The catalogue is refused, so whatever waits for it waits until the turn after the pause.
async function refusedCatalogue(f:Awaited<ReturnType<typeof caughtUp>>,source:Warehouse,changed:SourceIssue,seen:()=>Promise<unknown>) {
  let shown:unknown;
  source.before=async operation=>{if (operation==='environment') {shown=await seen();throw new SourceFailure('retry',60_000);}};
  source.changeItems=[changed];
  await f.wake();
  await until(async()=>{
    const pass=await f.passRow();
    return f.operations().includes('environment') && pass && !pass.lease && pass.remaining>30 || undefined;
  },'the transfer does not wait',15_000);
  return shown;
}
const gateValues=async(f:Awaited<ReturnType<typeof caughtUp>>)=>(await f.db.pool.query<{value:unknown}>(`SELECT v.value FROM customfield_values v
  JOIN customfield_definitions c ON c.id=v.field_id WHERE c.name=$1`,[gate.name])).rows.map(row=>row.value);

test('while a replica of an earlier release works, values and sprints are written with their page: that release keeps nothing that waits',async t=>{
  const source=new Warehouse(1);
  source.catalogue={fields:[gate],sprints:[{id:'72',name:'Сборка',state:'active',startDate:'2024-01-18T08:30:00Z'}]};
  const f=await caughtUp(t,source);
  await f.db.pool.query("INSERT INTO cluster_nodes(release,state,seen_at) VALUES('1.3.0','ready',now()+interval '1 hour')");
  const changed={...retitled(1,'Receive by Friday') as ReturnType<typeof sourceIssue>,environment:{sprints:['72'],fields:{[gate.id]:'North'}}};
  const shown=await refusedCatalogue(f,source,changed,async()=>[(await f.db.pool.query<{name:string}>(`SELECT s.name FROM issues i
    JOIN board_sprints s ON s.id=i.board_sprint_id JOIN peer_sync_bindings b ON b.issue_id=i.id`)).rows.map(row=>row.name),await gateValues(f)]);
  assert.deepEqual(shown,[['Сборка'],['North']]);
  const {rows:[pass]}=await f.db.pool.query<{held:boolean}>("SELECT checkpoint#>'{unsettled,fields}' IS NOT NULL AS held FROM peer_project_passes");
  assert.deepEqual([pass,(await f.db.pool.query('SELECT FROM customfield_unknown_values')).rowCount],[{held:false},0]);
});
