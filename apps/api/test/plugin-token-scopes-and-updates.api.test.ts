import assert from 'node:assert/strict';
import {createHmac,hkdfSync} from 'node:crypto';
import {test} from 'node:test';
import type {Issue,Page,WorkflowState} from '@taskcup/shared';
import {issueFixture,rejected,response} from './issues-fixture';
import {apiToken,bearer,deploy,remote,settled} from './fixtures/plugin-app';
import {until,withWebhookEnv} from './fixtures/webhooks';

test('an API token installs, updates, rolls back or enables an app only within its own scopes',async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {state,base}=await remote(t);
  const manifest=(key:string,version:string,scopes:string[])=>({schemaVersion:1,kind:'remote',key,name:'Тарифы перевозчика',
    version,author:'Склад',description:'Пересчитывает тарифы',scopes,events:[],modules:[],baseUrl:base});
  const adminOnly=(await apiToken(f,['system:admin'])).secret;
  const adminWriter=(await apiToken(f,['system:admin','write'])).secret;
  const install=(token:string,body:Record<string,unknown>)=>fetch(f.base+'/admin/plugins',{method:'POST',headers:bearer(token),
    body:JSON.stringify({consent:true,...body})});
  const accounts=async()=>(await f.db.pool.query('SELECT 1 FROM users WHERE service_account')).rowCount;
  const before=await accounts();

  await rejected(await install(adminOnly,{manifest:manifest('tariffs','1.0.0',['write'])}),403,'PLUGIN_SCOPE_EXCEEDS_TOKEN');
  await response(await install(adminOnly,{manifest:manifest('tariffs','1.0.0',['write']),projectId:f.main.id}),403);
  await response(await install(adminOnly,{manifest:manifest('tariffs','1.0.0',['project:admin']),projectId:f.main.id}),403);
  assert.equal(await accounts(),before);
  assert.equal(state.credentials.apiToken,undefined);
  assert.equal((await f.db.pool.query("SELECT 1 FROM plugin_operations WHERE key='tariffs'")).rowCount,0);

  const reader=await response<{id:string}>(await install(adminOnly,{manifest:manifest('tariff-reader','1.0.0',['read'])}),202);
  assert.equal((await settled(f,reader.id)).status,'done');
  const writer=await response<{id:string}>(await install(adminWriter,{manifest:manifest('tariffs','1.0.0',['write'])}),202);
  assert.equal((await settled(f,writer.id)).status,'done');
  const minted=state.credentials.apiToken!;
  await response(await fetch(f.base+f.list,{method:'POST',headers:bearer(minted),body:JSON.stringify({title:'Тариф на Вену'})}),201);

  await rejected(await install(adminOnly,{manifest:manifest('tariff-reader','1.1.0',['read','write']),expectedVersion:'1.0.0'}),403,
    'PLUGIN_SCOPE_EXCEEDS_TOKEN');
  const narrowed=await response<{id:string}>(await install(adminOnly,{manifest:manifest('tariffs','1.1.0',['read']),
    expectedVersion:'1.0.0'}),202);
  assert.equal((await settled(f,narrowed.id)).status,'done');
  await rejected(await fetch(f.base+'/admin/plugins/tariffs/rollback',{method:'POST',headers:bearer(adminOnly),
    body:JSON.stringify({expectedVersion:'1.1.0',consent:true})}),403,'PLUGIN_SCOPE_EXCEEDS_TOKEN');

  const widened=await response<{id:string}>(await install(adminWriter,{manifest:manifest('tariffs','1.2.0',['write']),
    expectedVersion:'1.1.0'}),202);
  assert.equal((await settled(f,widened.id)).status,'done');
  const disabled=await response<{id:string}>(await f.request(f.admin,'/admin/plugins/tariffs','PATCH',{enabled:false}),202);
  assert.equal((await settled(f,disabled.id)).status,'done');
  await rejected(await fetch(f.base+'/admin/plugins/tariffs',{method:'PATCH',headers:bearer(adminOnly),
    body:JSON.stringify({enabled:true})}),403,'PLUGIN_SCOPE_EXCEEDS_TOKEN');
  const enabled=await response<{id:string}>(await fetch(f.base+'/admin/plugins/tariffs',{method:'PATCH',headers:bearer(adminWriter),
    body:JSON.stringify({enabled:true})}),202);
  assert.equal((await settled(f,enabled.id)).status,'done');
  const removed=await response<{id:string}>(await fetch(f.base+'/admin/plugins/tariffs',{method:'DELETE',headers:bearer(adminOnly),
    body:JSON.stringify({confirm:true,expectedVersion:'1.2.0'})}),202);
  assert.equal((await settled(f,removed.id)).status,'done');
});

test('an update drops queued work of a removed module with an audit record and a full quota never loses a post function silently',async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t,{PLUGIN_RUNTIME_PENDING_PER_APP:'2'});
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {state,base}=await remote(t);
  const manifest=(version:string,withQueue:boolean)=>({schemaVersion:1,kind:'remote',key:'parked-queue',name:'Очередь склада',
    version,author:'Склад',description:'Синхронизирует партии',scopes:['read'],events:[],modules:[],baseUrl:base,
    triggers:{queues:withQueue?[{key:'updates',path:'/q'}]:[],web:[{key:'receive',path:'/w'}]},
    process:{postFunctions:[{key:'log-route',path:'/post'}]}});
  await deploy(f,manifest('1.0.0',true),{projectId:f.main.id});
  const token=state.credentials.apiToken!;
  state.healthy=false;
  const queued:string[]=[];
  for (const text of ['Партия 1','Партия 2']) {
    const job=await response<{id:string}>(await fetch(f.base+'/plugins/queues/updates',{method:'POST',headers:bearer(token),
      body:JSON.stringify({payload:{text}})}),202);
    await until(()=>state.calls.find(call=>call.body.id===job.id),'first attempt');
    queued.push(job.id);
  }
  await deploy(f,manifest('1.0.1',false),{projectId:f.main.id,expectedVersion:'1.0.0'});
  const {rows:jobs}=await f.db.pool.query<{state:string;error_code:string}>(
    'SELECT state,error_code FROM plugin_runtime_jobs WHERE id=ANY($1::uuid[])',[queued]);
  assert.deepEqual(jobs,[{state:'cancelled',error_code:'PLUGIN_MODULE_REMOVED'},{state:'cancelled',error_code:'PLUGIN_MODULE_REMOVED'}]);
  const {rows:cancelled}=await f.db.pool.query<{action:string;route:string;plugin_key:string}>(
    "SELECT action,route,plugin_key FROM audit_entries WHERE route LIKE 'runtime/cancel/%'");
  assert.deepEqual(cancelled,[{action:'plugins.configure',route:'runtime/cancel/queues/updates',plugin_key:'parked-queue'}]);

  const {url}=await response<{url:string}>(await fetch(f.base+'/plugins/web-urls/receive',{method:'POST',
    headers:bearer(state.credentials.apiToken!),body:'{}'}),201);
  const call=()=>fetch(f.base+new URL(url).pathname.replace(/^\/api/,''),{method:'POST',
    headers:{'content-type':'application/json'},body:'{"партия":3}'});
  for (let n=0;n<2;n++) await response(await call(),202);
  await rejected(await call(),409,'PLUGIN_RUNTIME_QUOTA');

  const route='/projects/'+f.main.id+'/workflow';
  const {live,version}=await response<WorkflowState>(await f.request(f.admin,route),200);
  const initial=live.workflows[0]!.initialStatusId;
  const edge=live.workflows[0]!.transitions.find(rule=>rule.to!==initial && (rule.from===initial || rule.from===null))!;
  edge.pluginPostFunctions=[{pluginKey:'parked-queue',moduleKey:'log-route'}];
  const draft=await response<WorkflowState>(await f.request(f.admin,route+'/draft','PUT',{version,scheme:live}),200);
  await response(await f.request(f.admin,route+'/publish','POST',{version:draft.version}),200);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Отгрузка в Потсдам'}),201);
  await response(await f.request(f.member,'/issues/'+issue.key,'PATCH',{statusId:edge.to}),200);
  const {rows:post}=await f.db.pool.query("SELECT 1 FROM plugin_runtime_jobs WHERE kind='postFunctions'");
  assert.equal(post.length,0);
  const {rows:dropped}=await f.db.pool.query<{action:string;object_id:string;plugin_key:string;actor_id:string}>(
    "SELECT action,object_id,plugin_key,actor_id FROM audit_entries WHERE route='workflow/postFunctions/log-route'");
  assert.deepEqual(dropped,[{action:'plugins.workflow.skip',object_id:issue.id,plugin_key:'parked-queue',actor_id:f.member.id}]);
});

test('a replayed signed web trigger request does not queue the work twice',async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {state,base}=await remote(t);
  await deploy(f,{schemaVersion:1,kind:'remote',key:'signed-hook',name:'Оплаты',version:'1.0.0',author:'Касса',
    description:'Принимает оплаты',scopes:['read'],events:[],modules:[],baseUrl:base,
    triggers:{web:[{key:'receive',path:'/w',verification:'hmac'}]}});
  const {url}=await response<{url:string}>(await fetch(f.base+'/plugins/web-urls/receive',{method:'POST',
    headers:bearer(state.credentials.apiToken!),body:'{}'}),201);
  const key=Buffer.from(hkdfSync('sha256',state.credentials.sharedSecret!,'','taskcup/plugins/v1/web-trigger',32));
  const send=(body:string)=>{
    const stamp=Math.floor(Date.now()/1000);
    const signature=stamp+'.'+createHmac('sha256',key).update(stamp+'.'+body).digest('hex');
    const request=()=>fetch(f.base+new URL(url).pathname.replace(/^\/api/,''),{method:'POST',
      headers:{'content-type':'application/json','x-taskcup-signature':signature},body});
    return request;
  };
  const payment=send('{"payment":"оплачено","amount":1500}');
  const first=await response<{id:string}>(await payment(),202);
  const replay=await response<{id:string}>(await payment(),202);
  assert.equal(replay.id,first.id);
  const replays=await Promise.all([1,2,3].map(async()=>response<{id:string}>(await payment(),202)));
  assert.ok(replays.every(receipt=>receipt.id===first.id));
  const other=await response<{id:string}>(await send('{"payment":"оплачено","amount":1600}')(),202);
  assert.notEqual(other.id,first.id);
  const {rows}=await f.db.pool.query("SELECT 1 FROM plugin_runtime_jobs WHERE kind='web'");
  assert.equal(rows.length,2);
});

test('an app search function that returns trashed or hidden issues filters them out and caches the result',async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const kept=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Груз в Вену'}),201);
  const trashed=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Груз в Бремен'}),201);
  const other=await f.project('ARCH');
  const foreign=await response<Issue>(await f.request(f.admin,'/projects/'+other.id+'/issues','POST',{title:'Груз в Руан'}),201);
  await f.db.pool.query('UPDATE issues SET deleted_at=now() WHERE id=$1',[trashed.id]);
  const {state,base}=await remote(t,path=>path==='/query-functions/route'
    ?[200,{issueIds:[kept.id,trashed.id,foreign.id,'00000000-0000-4000-8000-000000000000']}]:undefined);
  await deploy(f,{schemaVersion:1,kind:'remote',key:'route-check',name:'Маршруты',version:'1.0.0',author:'Логистика',
    description:'Маршруты грузов',scopes:['read'],events:[],modules:[],baseUrl:base,queryFunctions:[{key:'route',arguments:['city']}]},
  {projectId:f.main.id});
  const q='/query/search?'+new URLSearchParams({q:'key IN route-check.route("Вена") ORDER BY key'});
  for (const actor of [f.viewer,f.member,f.admin]) {
    const page=await response<Page<{id:string}>>(await f.request(actor,q),200);
    assert.deepEqual(page.items.map(item=>item.id),[kept.id]);
  }
  assert.equal(state.calls.filter(call=>call.path==='/query-functions/route').length,1);
});

test('a project tab action requires the right to edit issues there and tells the app who acted',async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {state,base}=await remote(t,path=>path.startsWith('/ui/')?[200,{values:{status:'Пересчитано'}}]:undefined);
  const title={ru:'Пересчёт тарифов',en:'Tariffs'};
  await deploy(f,{schemaVersion:1,kind:'remote',key:'tariff-tab',name:'Тарифы',version:'1.0.0',author:'Склад',
    description:'Тарифы перевозчиков',scopes:['write'],events:[],baseUrl:base,modules:[{key:'tariffs',slot:'project.tab',title,
      uiData:'/ui/data',uiActions:{recalc:'/ui/recalc'},
      ui:[{kind:'heading',text:title,dataKey:'status'},{kind:'button',action:'recalc',text:{ru:'Пересчитать',en:'Recalc'}}]}]},
  {projectId:f.main.id});
  const context={slot:'project.tab',projectId:f.main.id};
  const listed=async (actor:typeof f.viewer)=>(await response<Page<{installationId:string;uiCanInvoke?:false}>>(
    await f.request(actor,'/plugins/modules?'+new URLSearchParams(context)),200)).items[0]!;
  const app=await listed(f.member);
  assert.equal(app.uiCanInvoke,undefined);
  assert.equal((await listed(f.viewer)).uiCanInvoke,false);
  const path='/plugins/ui/'+app.installationId+'/tariffs';
  const action={kind:'action',action:'recalc',values:{},version:'1.0.0',context};
  await rejected(await f.request(f.viewer,path,'POST',action),403,'FORBIDDEN');
  assert.equal(state.calls.length,0);
  await response(await f.request(f.viewer,path,'POST',{kind:'data',version:'1.0.0',context}),200);
  assert.deepEqual(state.calls.at(-1)?.body.context,context);
  await response(await f.request(f.member,path,'POST',action),200);
  const acted=state.calls.at(-1)!;
  assert.equal(acted.path,'/ui/recalc');
  assert.deepEqual(acted.body.context,{...context,accountId:f.member.id});
});

test('app requests are limited per requester so administrators are not flooded with mail',async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t,{PLUGIN_REQUESTS_PER_DAY:'3'});
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const ask=(actor:typeof f.member,name:string)=>f.request(actor,'/plugins/requests','POST',{name,description:'Нужен для склада'});
  for (const name of ['Тарифы','Маршруты','Склады']) await response(await ask(f.member,name),201);
  await rejected(await ask(f.member,'Перевозчики'),429,'PLUGIN_REQUEST_RATE');
  await response(await ask(f.viewer,'Перевозчики'),201);
  const {rows}=await f.db.pool.query<{n:number}>(
    "SELECT count(*)::int AS n FROM notifications WHERE user_id=$1 AND system_notice='plugins.request.pending'",[f.admin.id]);
  assert.equal(rows[0]!.n,4);
});
