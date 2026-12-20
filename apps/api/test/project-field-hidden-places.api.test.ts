import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {SourceField} from '../src/modules/peer-sync/project-environment';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {sourceIssue} from './fixtures/project-sync-pass';
import {twoWay,WritingSource} from './fixtures/source-writeback';
import {until} from './fixtures/webhooks';

// The source closes both fields after the transfer. Whatever reads them later must tell neither a name nor a value.
const seal:SourceField={id:'seal',name:'Номер пломбы',kind:'text',global:false},inspector:SourceField={id:'inspector',name:'Ревизор рампы',kind:'people',global:false};
const guard={id:'user-902',name:'Тайный ревизор',email:'inspector@example.test',active:true};
const secrets=/Номер пломбы|Ревизор рампы|ПЛОМБА-7741|ПЛОМБА-9902|Тайный ревизор/u;

class Sealed extends WritingSource {
  fields=[seal,inspector];
  values:Record<string,string|(typeof guard)[]>={seal:'ПЛОМБА-7741',inspector:[guard]};
  constructor() {
    super(2);
    Object.assign(this.capabilities,{environment:['fields']});
    const plain=this.issue;
    this.issue=number=>({...plain(number),participants:[guard],environment:{fields:{...this.values}}});
  }
  async environment() {
    this.calls.push({operation:'environment',cursor:null});
    await this.before('environment',null);
    return {fields:structuredClone(this.fields)};
  }
}

async function fixture(t:TestContext) {
  const source=new Sealed(),f=await twoWay(t,2,source);
  await f.idle();
  const project='/projects/'+(await f.status())!.projectId,site='/projects/'+f.main.id+'/peer-sites/'+f.site.id;
  const close=()=>{source.fields=source.fields.map(field=>({...field,readable:false}));};
  const round=async(...numbers:number[])=>{source.changeItems=numbers.map(source.issue);await f.wake();await f.idle();};
  const text=async(path:string)=>{
    const reply=await f.request(f.admin,path);
    assert.ok(reply.ok,path+' returned '+reply.status);
    return reply.text();
  };
  // Everything that shows the transfer or one of its issues.
  const places=async(number=1)=>({
    status:await text(f.path+'/status?remoteProject='+f.selection.remoteProject),
    report:await text(f.path+'/report?remoteProject='+f.selection.remoteProject),
    csv:await text(f.path+'/report.csv?remoteProject='+f.selection.remoteProject),
    removal:await text(site+'/removal'),
    issue:await text('/issues/SHOP-'+number),
    history:await text('/issues/SHOP-'+number+'/history'),
    fields:await text(project+'/custom-fields'),
  });
  const silent=async(number=1)=>{
    for (const [place,shown] of Object.entries(await places(number))) assert.doesNotMatch(shown,secrets,place);
  };
  return {...f,source,site,project,close,round,places,silent};
}
const reason=(f:Awaited<ReturnType<typeof fixture>>,name:string)=>
  until(async()=>(await f.status())!.problems.some(problem=>problem.reason===name) || undefined,'no report of '+name,20_000);

test('the fields are in sight before the source closes them (control)',async t=>{
  const f=await fixture(t),{issue,fields}=await f.places();
  assert.match(fields,secrets);
  assert.match(issue,/ПЛОМБА-7741/u);
});

test('the report of a conflict names the title in dispute and nothing of a closed field',async t=>{
  const f=await fixture(t);
  f.source.failWrite=()=>new SourceFailure('write-denied');
  await f.patch('/issues/SHOP-1',{title:'Отгрузка сверена'});
  await reason(f,'write-denied');
  f.close();
  f.source.remote.set(sourceIssue(1).id,{title:'Отгрузка перенесена',updated:new Date().toISOString()});
  f.source.values.seal='ПЛОМБА-9902';
  await f.round(1);
  await reason(f,'conflict');
  assert.match((await f.places()).report,/Отгрузка перенесена/u);
  await f.silent();
});

test('a value edited here in a field the source closed is no conflict to tell about',async t=>{
  const f=await fixture(t);
  await f.db.pool.query("UPDATE customfield_values v SET value='\"ПЛОМБА-9902\"' FROM issues i WHERE i.id=v.issue_id AND i.number=1 AND v.value='\"ПЛОМБА-7741\"'");
  Object.assign(f.source,{fields:[],values:{}});
  for (let reading=0;reading<2;reading++) {await f.round(1);await f.later();}
  await f.silent();
});

test('the removal window counts the edits that did not arrive and says nothing of a closed field',async t=>{
  const f=await fixture(t);
  f.close();
  await f.round(1);
  await f.control('pause');
  await f.patch('/issues/SHOP-1',{title:'Отгрузка сверена'});
  const {unsentIssues}=JSON.parse((await f.places()).removal) as {unsentIssues?:number};
  assert.equal(unsentIssues,1);
  await f.silent();
});

test('a value that waited for the list of fields is neither shown nor kept once its field is closed',async t=>{
  const f=await fixture(t);
  f.source.values.seal='ПЛОМБА-9902';
  f.source.before=async operation=>{if (operation==='environment') throw new SourceFailure('retry',60_000);};
  f.source.changeItems=[f.source.issue(1)];
  await f.wake();
  await until(async()=>{
    const pass=await f.passRow();
    return pass && !pass.lease && pass.remaining>30 && JSON.stringify(pass.checkpoint).includes('9902') || undefined;
  },'the value does not wait',20_000);
  for (const [place,shown] of Object.entries(await f.places())) assert.doesNotMatch(shown,/ПЛОМБА-9902/u,place);
  f.close();
  f.source.before=async()=>{};
  await f.wake();
  await f.idle();
  await f.silent();
  assert.doesNotMatch(JSON.stringify((await f.passRow())!.checkpoint),secrets);
  assert.equal((await f.db.pool.query("SELECT FROM customfield_values WHERE value::text LIKE '%9902%'")).rowCount,0);
});

test('a person of a closed field is matched without being named',async t=>{
  const f=await fixture(t);
  f.close();
  f.source.changeItems=[{...f.source.issue(1),title:'Отгрузка перенесена'}];
  await f.wake();
  await f.idle();
  await f.silent();
});

test('a full reading for the details an earlier release missed brings no value of a closed field',async t=>{
  const f=await fixture(t);
  f.close();
  await f.round();
  f.source.values.seal='ПЛОМБА-9902';
  f.source.detailsByKind={comment:[]};
  await f.db.pool.query("UPDATE peer_project_passes SET checkpoint=checkpoint-'details',next_snapshot_at=clock_timestamp()");
  f.source.calls.length=0;
  await f.wake();
  await until(()=>f.source.calls.some(call=>call.operation==='issues') || undefined,'the issues were not read again',20_000);
  await f.idle();
  await f.silent();
  assert.equal((await f.db.pool.query("SELECT FROM customfield_values WHERE value::text LIKE '%9902%'")).rowCount,0);
});
