import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue,Page} from '@taskcup/shared';
import {bearer,deploy,pluginFixture as fixture,remote as stub,remoteManifest as manifestOf,settled as settle,type Fixture} from './fixtures/plugin-app';
import {response} from './issues-fixture';

const search=(q:string)=>'/query/search?'+new URLSearchParams({q});
async function body(res:Response) {return (await res.text()).slice(0,300);}

const keys=async(f:Fixture,actor:Fixture['viewer'],q:string)=>{
  const res=await f.request(actor,search(q));
  if (res.status!==200) return 'HTTP '+res.status+' '+await body(res);
  return (await res.json() as Page<{key:string}>).items.map(item=>item.key);
};

test('a trashed issue returns to an app answer after restore, across disable and enable, a permanent delete and parallel searches',async t=>{
  const f=await fixture(t);
  const make=async(title:string)=>response<Issue>(await f.request(f.admin,f.list,'POST',{title}),201);
  const a=await make('Груз А'),b=await make('Груз Б'),c=await make('Груз В');
  await f.db.pool.query('UPDATE issues SET deleted_at=now() WHERE id=ANY($1::uuid[])',[[b.id,c.id]]);
  const {state,base}=await stub(t,path=>path==='/query-functions/route'?[200,{issueIds:[a.id,b.id,c.id]}]:undefined);
  await deploy(f,manifestOf(base,'route-check',{queryFunctions:[{key:'route',arguments:['city']}]}),{projectId:f.main.id});
  const inside='key IN route-check.route("Вена") ORDER BY key',outside='project = SHIP AND key NOT IN route-check.route("Вена") ORDER BY key';
  assert.deepEqual(await keys(f,f.viewer,inside),[a.key]);
  await f.db.pool.query('DELETE FROM issues WHERE id=$1',[c.id]);
  await f.db.pool.query('UPDATE issues SET deleted_at=NULL WHERE id=$1',[b.id]);
  for (const enabled of [false,true]) {
    const {id}=await response<{id:string}>(await f.request(f.admin,'/admin/plugins/route-check','PATCH',{enabled}),202);
    assert.equal((await settle(f,id)).status,'done');
  }
  state.healthy=false;
  const parallel=await Promise.all([1,2,3,4,5,6].map(()=>keys(f,f.viewer,inside)));
  for (const result of parallel) assert.deepEqual(result,[a.key,b.key].sort());
  assert.deepEqual(await keys(f,f.viewer,outside),[]);
  assert.equal(state.calls.filter(call=>call.path==='/query-functions/route').length,1);
  await f.db.pool.query('UPDATE issues SET deleted_at=now() WHERE id=$1',[b.id]);
  assert.deepEqual(await keys(f,f.viewer,inside),[a.key]);
  await f.db.pool.query('UPDATE issues SET deleted_at=NULL WHERE id=$1',[b.id]);
  assert.deepEqual(await keys(f,f.viewer,inside),[a.key,b.key].sort());
});

test('a duplicate open app request at the daily limit answers 409 and a new one 429',async t=>{
  const f=await fixture(t,{PLUGIN_REQUESTS_PER_DAY:'5'});
  const ask=(name:string)=>f.request(f.member,'/plugins/requests','POST',{name,description:'Нужен для складского учёта'});
  for (let i=0;i<5;i++) assert.equal((await ask('Приложение '+i)).status,201);
  assert.equal((await ask('Приложение 0')).status,409);
  assert.equal((await ask('Приложение новое')).status,429);
});

test('system column names in an app SQL manifest are refused at submission',async t=>{
  const f=await fixture(t);
  const {base}=await stub(t);
  const statuses:Record<string,number>={};
  for (const column of ['ctid','xmin','tableoid']) {
    const res=await f.request(f.admin,'/admin/plugins','POST',{consent:true,manifest:manifestOf(base,'ledger-'+column,
      {sqlStore:{migrations:[{version:1,steps:[{operation:'createTable',table:'delivery',primaryKey:'ref',columns:{ref:'text',[column]:'integer'}}]}]}})});
    statuses[column]=res.status;
  }
  assert.deepEqual(statuses,{ctid:400,xmin:400,tableoid:400});
});

test('queue jobs an update removes are counted in the audit',async t=>{
  const f=await fixture(t);
  const {state,base}=await stub(t);
  const manifest=(version:string,queues:string[])=>manifestOf(base,'queue-app',{version,triggers:{queues:queues.map(key=>({key,path:'/'+key})),web:[]}});
  await deploy(f,manifest('1.0.0',['gamma','delta']));
  state.healthy=false;
  const put=(queue:string,n:number)=>fetch(f.base+'/plugins/queues/'+queue,{method:'POST',headers:bearer(state.credentials.apiToken!),
    body:JSON.stringify({payload:{n,note:'Накладная №'+n}})});
  for (let n=0;n<4;n++) assert.equal((await put('gamma',n)).status,202);
  assert.equal((await put('delta',0)).status,202);
  await deploy(f,manifest('1.1.0',['delta']),{expectedVersion:'1.0.0'});
  const journal=await response<{items:{details:Record<string,unknown>}[]}>(await f.request(f.admin,'/admin/audit?action=plugins.configure'),200);
  const cancelled=journal.items.map(entry=>entry.details).filter(details=>String(details.route).startsWith('runtime/cancel/'));
  assert.deepEqual(cancelled,[{method:'INTERNAL',route:'runtime/cancel/queues/gamma',cancelledJobs:4,issueKeys:[]}]);
});

test('global and dashboard actions need an edit right in a served project and the app is not told who acted',async t=>{
  const f=await fixture(t);
  const {state,base}=await stub(t,path=>path.startsWith('/ui/')?[200,{values:{}}]:undefined);
  const title={ru:'Тариф',en:'Tariff'};
  const slots=['global.page','dashboard.widget'];
  await deploy(f,manifestOf(base,'tabs',{scopes:['write'],modules:slots.map(slot=>({key:slot.replace('.','-'),slot,title,uiData:'/ui/data',
    uiActions:{go:'/ui/go'},ui:[{kind:'button',action:'go',text:title}]}))}),{projectId:f.main.id});
  const {rows:[app]}=await f.db.pool.query<{id:string}>("SELECT id FROM plugin_installations WHERE key='tabs'");
  const act=(who:Fixture['admin'],slot:string)=>f.request(who,'/plugins/ui/'+app!.id+'/'+slot.replace('.','-'),'POST',
    {kind:'action',action:'go',values:{},version:'1.0.0',context:{slot}});
  const listed=async(who:Fixture['admin'],slot:string)=>{
    const res=await f.request(who,'/plugins/modules?slot='+slot);
    return res.status===200 ? JSON.stringify((await res.json() as Page<{uiCanInvoke?:boolean}>).items.map(i=>i.uiCanInvoke??'invocable')) : 'HTTP '+res.status;
  };
  const other=await f.project('ARCH');
  const editorElsewhere=f.outsider;
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[other.id,editorElsewhere.id]);
  const result:Record<string,string>={};
  for (const slot of slots) {
    for (const [name,who] of Object.entries({member:f.member,viewer:f.viewer,editorOfUnservedProject:editorElsewhere})) {
      state.calls.length=0;
      const res=await act(who,slot);
      result[slot+' '+name]=res.status+' '+(await listed(who,slot))+(state.calls[0]?' ctx='+JSON.stringify(state.calls[0].body.context):'');
    }
  }
  for (const slot of slots) {
    assert.match(result[slot+' member']!,/^200 \["invocable"\] ctx=\{"slot":"[a-z.]+"\}$/);
    assert.match(result[slot+' viewer']!,/^403 \[false\]$/);
    assert.match(result[slot+' editorOfUnservedProject']!,/^404 /);
  }
});
