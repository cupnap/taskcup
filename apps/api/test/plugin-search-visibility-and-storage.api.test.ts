import assert from 'node:assert/strict';
import {createHmac,hkdfSync} from 'node:crypto';
import {createServer} from 'node:http';
import {test} from 'node:test';
import type {AuditEntry,Issue,Page,WorkflowState} from '@taskcup/shared';
import {rejected,response} from './issues-fixture';
import {apiToken,bearer,deploy,pluginFixture,remote,remoteManifest,type Fixture} from './fixtures/plugin-app';
import {until,withWebhookEnv} from './fixtures/webhooks';

const title={ru:'Тариф',en:'Tariff'};
const search=(q:string)=>'/query/search?'+new URLSearchParams({q});
const keys=async(f:Fixture,actor:Fixture['viewer'],q:string)=>
  (await response<Page<{key:string}>>(await f.request(actor,search(q)),200)).items.map(item=>item.key);
const settledAll=(f:Fixture)=>until(async()=>(await f.db.pool.query(
  "SELECT FROM plugin_operations WHERE status='pending'")).rowCount?undefined:true,'operations settled');
async function installation(f:Fixture,key:string) {
  const {rows:[app]}=await f.db.pool.query<{id:string}>('SELECT id FROM plugin_installations WHERE key=$1',[key]);
  return app!.id;
}

test('an app search answer regains an issue as soon as the app can see it again',async t=>{
  const f=await pluginFixture(t);
  const kept=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Груз А'}),201);
  const trashed=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Груз Б'}),201);
  const foreignProject=await f.project('ARCH');
  const foreign=await response<Issue>(await f.request(f.admin,'/projects/'+foreignProject.id+'/issues','POST',{title:'Чужой груз'}),201);
  await f.db.pool.query('UPDATE issues SET deleted_at=now() WHERE id=$1',[trashed.id]);
  const {state,base}=await remote(t,path=>path==='/query-functions/route'?[200,{issueIds:[kept.id,trashed.id,foreign.id]}]:undefined);
  await deploy(f,remoteManifest(base,'route-check',{queryFunctions:[{key:'route',arguments:['city']}]}),{projectId:f.main.id});
  const inside='key IN route-check.route("Вена") ORDER BY key',outside='project = SHIP AND key NOT IN route-check.route("Вена") ORDER BY key';
  assert.deepEqual(await keys(f,f.viewer,inside),[kept.key]);
  assert.deepEqual(await keys(f,f.viewer,outside),[]);
  await f.db.pool.query('UPDATE issues SET deleted_at=NULL WHERE id=$1',[trashed.id]);
  // The stored answer is completed even while the app is down.
  state.healthy=false;
  assert.deepEqual(await Promise.all([1,2,3].map(()=>keys(f,f.viewer,inside))),Array(3).fill([kept.key,trashed.key]));
  assert.deepEqual(await keys(f,f.viewer,outside),[]);
  assert.equal(state.calls.length,1);
  const {rows:[stored]}=await f.db.pool.query<{issues:number}>('SELECT cardinality(issue_ids) AS issues FROM plugin_query_precomputations');
  assert.equal(stored!.issues,2);
});

test('an app search answer gains the issues once the app is admitted to their project',async t=>{
  const f=await pluginFixture(t);
  const kept=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Груз А'}),201);
  const second=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Груз Б'}),201);
  const {state,base}=await remote(t,path=>path==='/query-functions/route'?[200,{issueIds:[kept.id,second.id]}]:undefined);
  await deploy(f,remoteManifest(base,'route-check',{queryFunctions:[{key:'route',arguments:['city']}]}),{projectId:f.main.id});
  const {rows:[account]}=await f.db.pool.query<{id:string}>("SELECT account_id AS id FROM plugin_installations WHERE key='route-check'");
  await f.db.pool.query('DELETE FROM project_members WHERE user_id=$1',[account!.id]);
  const q='key IN route-check.route("Вена") ORDER BY key';
  assert.deepEqual(await keys(f,f.viewer,q),[]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[f.main.id,account!.id]);
  assert.deepEqual(await keys(f,f.viewer,q),[kept.key,second.key]);
  assert.equal(state.calls.length,1);
});

test('SQL manifests with a system column or an unusable name are refused before any operation starts',async t=>{
  const f=await pluginFixture(t);
  const {base}=await remote(t);
  const install=(steps:unknown[])=>f.request(f.admin,'/admin/plugins','POST',{consent:true,
    manifest:remoteManifest(base,'ledger',{sqlStore:{migrations:[{version:1,steps}]}})});
  const table=(name:string,columns:Record<string,string>,primaryKey='id')=>({operation:'createTable',table:name,primaryKey,columns});
  for (const column of ['tableoid','xmin','cmin','xmax','cmax','ctid']) {
    await rejected(await install([table('delivery',{id:'text',[column]:'text'})]),400,'INVALID_INPUT');
    await rejected(await install([table('delivery',{[column]:'text'},column)]),400,'INVALID_INPUT');
    await rejected(await install([table('delivery',{id:'text'}),{operation:'addColumn',table:'delivery',column,type:'text'}]),400,'INVALID_INPUT');
  }
  for (const name of ['a"b','a.b','Users','a;drop','a-b','_x','']) {
    await rejected(await install([table(name,{id:'text'})]),400,'INVALID_INPUT');
    await rejected(await install([table('delivery',{id:'text',[name]:'text'})]),400,'INVALID_INPUT');
  }
  assert.equal((await f.db.pool.query('SELECT FROM plugin_operations')).rowCount,0);
  await deploy(f,remoteManifest(base,'ledger',{sqlStore:{migrations:[{version:1,steps:[table('xmin',{id:'text',oid:'text'})]}]}}));
});

test('SQL storage keeps hostile names, values, filters and cursors inside one installation',async t=>{
  const f=await pluginFixture(t);
  const {state,base}=await remote(t);
  const store=(...steps:unknown[])=>({sqlStore:{migrations:[{version:1,steps}]}});
  await deploy(f,remoteManifest(base,'north',store(
    {operation:'createTable',table:'select',primaryKey:'order',columns:{order:'text',user:'number',constructor:'integer',from:'boolean',table:'text'}},
    {operation:'createTable',table:'users',primaryKey:'id',columns:{id:'number',v:'text'}})));
  const north=state.credentials.apiToken!;
  await deploy(f,remoteManifest(base,'south',store({operation:'createTable',table:'other',primaryKey:'id',columns:{id:'text'}})));
  const south=state.credentials.apiToken!;
  const call=(token:string,path:string,body:unknown)=>fetch(f.base+'/plugins/sql/'+path,{method:'POST',headers:bearer(token),
    body:typeof body==='string'?body:JSON.stringify(body)});
  const insert=(table:string,row:unknown)=>call(north,'mutations',{operation:'insert',table,row});
  const query=(token:string,table:string,extra:Record<string,unknown>={})=>call(token,'query',{operation:'select',table,...extra});

  const order=['а','Я','ё','Ё','e','É','a"b',"a'b",'a;b','',' ','я\n','0','10','9','😀','RESET ROLE; --','z'.repeat(1024)];
  for (const key of order) await response(await insert('select',{order:key,user:1.5,constructor:7,from:true,table:'x'}),200);
  for (const row of [{order:'a\u0000b'},{order:'\ud800'},{order:'ж'.repeat(1024)},{order:'q',constructor:2147483648},{order:'q',constructor:1.5},
    {order:5},{order:null},{order:'q',evil:'x'},JSON.parse('{"order":"q","__proto__":"x"}')]) await response(await insert('select',row),400);
  await rejected(await insert('select',{order:'а'}),409,'PLUGIN_SQL_CONFLICT');
  for (const id of [1e308,5e-324]) await response(await insert('users',{id,v:'x'}),200);
  await response(await call(north,'mutations','{"operation":"insert","table":"users","row":{"id":1e400}}'),400);

  for (const direction of ['asc','desc']) {
    const seen:string[]=[];
    let cursor:string|null=null;
    do {
      const page:{rows:{order:string}[];nextCursor:string|null}=await response(
        await query(north,'select',{direction,limit:3,...(cursor?{cursor}:{})}),200);
      seen.push(...page.rows.map(row=>row.order));
      cursor=page.nextCursor;
    } while (cursor);
    assert.deepEqual([...seen].sort(),[...order].sort(),direction);
  }
  const {nextCursor}=await response<{nextCursor:string}>(await query(north,'select',{limit:2}),200);
  await response(await query(north,'select',{limit:2,where:{order:{operator:'gt',value:'a'}},cursor:nextCursor}),400);
  await response(await query(north,'select',{cursor:'x.'+'a'.repeat(43)}),400);
  for (const table of ['users','select','issues','pg_authid']) await response(await query(south,table),404);
  for (const table of ['other" UNION SELECT 1--','pg_catalog.pg_authid','other; RESET ROLE']) await response(await query(south,table),400);
  assert.deepEqual((await response<{rows:unknown[]}>(await query(north,'select',{where:{order:{operator:'eq',value:"x' OR 1=1 --"}}}),200)).rows,[]);
  assert.equal((await response<{rows:unknown[]}>(await query(north,'select',{where:{order:{operator:'eq',value:'RESET ROLE; --'}}}),200)).rows.length,1);
  await response(await query(north,'select',{where:{order:{operator:'= 1 OR 1=1 --',value:'x'}}}),400);
  await response(await query(north,'select',{where:{xmin:{operator:'ne',value:'x'}}}),400);
  await response(await call(north,'query',[1]),400);
  await response(await f.request(f.admin,'/plugins/sql/query','POST',{operation:'select',table:'users'}),403);

  await response(await f.request(f.admin,'/admin/plugins/north','DELETE',{confirm:true,expectedVersion:'1.0.0'}),202);
  await response(await query(north,'select'),401);
  await response(await query(south,'other'),200);
  assert.equal((await f.db.pool.query("SELECT FROM pg_namespace WHERE nspname LIKE 'trk\\_sql\\_%'")).rowCount,1);
});

test('an installing token must cover every scope of the app and an app token installs nothing',async t=>{
  const f=await pluginFixture(t);
  const {state,base}=await remote(t);
  let count=0;
  const install=async(scopes:Parameters<typeof apiToken>[1],appScopes:string[],extra:Record<string,unknown>={})=>{
    const {secret}=await apiToken(f,scopes);
    return fetch(f.base+'/admin/plugins',{method:'POST',headers:bearer(secret),
      body:JSON.stringify({manifest:remoteManifest(base,'app-'+count++,{scopes:appScopes}),consent:true,...extra})});
  };
  for (const scopes of [['write'],['project:admin'],['read','write']]) await rejected(await install(['system:admin'],scopes),403,'PLUGIN_SCOPE_EXCEEDS_TOKEN');
  for (const scopes of [['read'],[],['system:admin']]) await response(await install(['system:admin'],scopes),202);
  await response(await install(['system:admin'],['write','write']),400);
  const project={projectId:f.main.id};
  await rejected(await install(['system:admin','read'],['project:admin']),403,'PLUGIN_SCOPE_EXCEEDS_TOKEN');
  await rejected(await install(['system:admin','write'],['project:admin']),403,'PLUGIN_SCOPE_EXCEEDS_TOKEN');
  await response(await install(['system:admin','write'],['write'],project),403);
  await response(await install(['system:admin','write','project:admin'],['project:admin']),202);
  await response(await install(['system:admin','write','project:admin'],['write'],project),202);
  for (const scopes of [['write'],['read'],['project:admin']] as const) {
    await response(await install([...scopes],['project:admin']),403);
    await response(await install([...scopes],['write'],project),403);
  }
  await response(await install(['system:admin'],['write'],{environment:'staging',projectIds:[f.main.id]}),403);
  await settledAll(f);
  await deploy(f,remoteManifest(base,'site-admin',{scopes:['system:admin']}));
  const own=state.credentials.apiToken!;
  const as=(path:string,method='GET',body?:unknown)=>fetch(f.base+path,{method,headers:bearer(own),body:body===undefined?undefined:JSON.stringify(body)});
  for (const path of ['/admin/audit','/admin/plugins','/admin/policies']) await response(await as(path),403);
  await response(await as('/admin/plugins','POST',{manifest:remoteManifest(base,'self'),consent:true}),403);
  await response(await as('/service-accounts','POST',{name:'Попытка'}),403);
  await response(await as(f.list,'POST',{title:'Запись'}),403);
  await response(await as('/issues/SHIP-1'),404);
});

test('a web trigger replay survives a full queue, the removal of the trigger and its return',async t=>{
  const f=await pluginFixture(t,{PLUGIN_RUNTIME_PENDING_PER_APP:'2'});
  const {state,base}=await remote(t);
  const manifest=(version:string,triggers:string[])=>remoteManifest(base,'signed-hook',{version,
    triggers:{web:triggers.map(key=>({key,path:'/w',verification:'hmac'}))}});
  await deploy(f,manifest('1.0.0',['receive','second']));
  const url=async(key:string)=>(await response<{url:string}>(await fetch(f.base+'/plugins/web-urls/'+key,
    {method:'POST',headers:bearer(state.credentials.apiToken!),body:'{}'}),201)).url;
  const first=await url('receive'),second=await url('second');
  const key=Buffer.from(hkdfSync('sha256',state.credentials.sharedSecret!,'','taskcup/plugins/v1/web-trigger',32));
  const signed=(body:string,stamp=Math.floor(Date.now()/1000))=>
    ({body,signature:stamp+'.'+createHmac('sha256',key).update(stamp+'.'+body).digest('hex')});
  const send=(hook:string,message:{body:string;signature:string})=>fetch(f.base+new URL(hook).pathname.replace(/^\/api/,''),
    {method:'POST',headers:{'content-type':'application/json','x-taskcup-signature':message.signature},body:message.body});
  state.healthy=false;
  const a=signed('{"n":1}'),b=signed('{"n":2}');
  const accepted=await response<{id:string}>(await send(first,a),202);
  await response(await send(first,b),202);
  await rejected(await send(first,signed('{"n":3}')),409,'PLUGIN_RUNTIME_QUOTA');
  assert.equal((await response<{id:string}>(await send(first,a),202)).id,accepted.id);
  await rejected(await send(second,a),409,'PLUGIN_RUNTIME_QUOTA');
  for (const message of [{...a,signature:a.signature.toUpperCase()},signed('{"n":1}',Math.floor(Date.now()/1000)-400),{body:'{}',signature:''}])
    await response(await send(first,message),404);
  await deploy(f,manifest('1.0.1',['second']),{expectedVersion:'1.0.0'});
  await response(await send(first,a),404);
  state.healthy=true;
  await response(await send(second,signed('{"n":4}')),202);
  await deploy(f,manifest('1.0.2',['receive','second']),{expectedVersion:'1.0.1'});
  assert.equal((await response<{id:string}>(await send(first,a),202)).id,accepted.id);
  const jobs=await until(async()=>{
    const {rows}=await f.db.pool.query<{module_key:string;state:string}>('SELECT module_key,state FROM plugin_runtime_jobs ORDER BY created_at');
    return rows.some(row=>row.state==='pending' || row.state==='running')?undefined:rows;
  },'jobs finished',10000);
  assert.deepEqual(jobs,[{module_key:'receive',state:'cancelled'},{module_key:'receive',state:'cancelled'},{module_key:'second',state:'done'}]);
});

test('cancelled work of a removed module is audited with its number and its issues',async t=>{
  const f=await pluginFixture(t);
  const {state,base}=await remote(t);
  const manifest=(version:string,withWork:boolean)=>remoteManifest(base,'post-app',{version,
    triggers:{queues:[{key:'beta',path:'/beta'},...(withWork?[{key:'alpha',path:'/alpha'}]:[])],web:[]},
    process:{postFunctions:withWork?[{key:'log',path:'/post'}]:[]}});
  await deploy(f,manifest('1.0.0',true),{projectId:f.main.id});
  const route='/projects/'+f.main.id+'/workflow';
  const {live,version}=await response<WorkflowState>(await f.request(f.admin,route),200);
  const initial=live.workflows[0]!.initialStatusId;
  const edge=live.workflows[0]!.transitions.find(rule=>rule.to!==initial && (rule.from===initial || rule.from===null))!;
  edge.pluginPostFunctions=[{pluginKey:'post-app',moduleKey:'log'}];
  const draft=await response<WorkflowState>(await f.request(f.admin,route+'/draft','PUT',{version,scheme:live}),200);
  await response(await f.request(f.admin,route+'/publish','POST',{version:draft.version}),200);
  const move=async()=>{
    const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Груз'}),201);
    await response(await f.request(f.member,'/issues/'+issue.key,'PATCH',{statusId:edge.to}),200);
    return issue;
  };
  const skipped=async()=>(await f.db.pool.query("SELECT FROM audit_entries WHERE action='plugins.workflow.skip'")).rowCount;
  state.healthy=false;
  const first=await move(),second=await move();
  const put=(queue:string,n:number)=>fetch(f.base+'/plugins/queues/'+queue,{method:'POST',headers:bearer(state.credentials.apiToken!),
    body:JSON.stringify({payload:{n}})});
  for (let n=0;n<3;n++) await response(await put('alpha',n),202);
  await response(await put('beta',0),202);
  assert.equal(await skipped(),0);
  await deploy(f,manifest('1.1.0',false),{projectId:f.main.id,expectedVersion:'1.0.0'});
  const journal=await response<{items:AuditEntry[]}>(await f.request(f.admin,'/admin/audit?action=plugins.configure'),200);
  assert.deepEqual(journal.items.filter(entry=>entry.details.route.startsWith('runtime/cancel/')).map(entry=>entry.details)
    .sort((x,y)=>x.route.localeCompare(y.route)),[
    {method:'INTERNAL',route:'runtime/cancel/postFunctions/log',cancelledJobs:2,issueKeys:[first.key,second.key].sort()},
    {method:'INTERNAL',route:'runtime/cancel/queues/alpha',cancelledJobs:3,issueKeys:[]},
  ]);
  assert.ok(journal.items.every(entry=>entry.details.route.startsWith('runtime/cancel/') || entry.details.cancelledJobs===undefined));
  await move();
  assert.equal(await skipped(),1);
  state.healthy=true;
  await response(await f.request(f.admin,'/admin/plugins/post-app','DELETE',{confirm:true,expectedVersion:'1.1.0'}),202);
  await move();
  assert.equal(await skipped(),2);
});

test('work cancelled while its call is in flight stays cancelled through disable, update and enable',async t=>{
  const f=await pluginFixture(t,{PLUGIN_RUNTIME_PENDING_PER_APP:'3'});
  let release:(()=>void)|undefined;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const calls:string[]=[];
  let token='';
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}') as {apiToken?:string};
    if (body.apiToken) token=body.apiToken;
    if (!req.url!.startsWith('/lifecycle/')) {
      calls.push(req.url!);
      if (req.url==='/alpha') await held;
    }
    res.writeHead(204).end();
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{release!();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const address=server.address();
  assert.ok(address && typeof address==='object');
  const manifest=(version:string,queues:string[])=>remoteManifest('http://127.0.0.1:'+address.port,'inflight',{version,
    triggers:{queues:queues.map(key=>({key,path:'/'+key})),web:[]}});
  const put=async(queue:string)=>response(await fetch(f.base+'/plugins/queues/'+queue,
    {method:'POST',headers:bearer(token),body:'{"payload":{"n":1}}'}),202);
  const states=async()=>(await f.db.pool.query<{module_key:string;state:string}>(
    'SELECT module_key,state FROM plugin_runtime_jobs ORDER BY created_at')).rows.map(row=>row.module_key+' '+row.state);
  await deploy(f,manifest('1.0.0',['alpha','beta']),{projectId:f.main.id});
  await put('alpha');
  await until(()=>calls.includes('/alpha')?true:undefined,'call in flight');
  await put('alpha'); await put('beta');
  await deploy(f,manifest('1.0.1',['beta']),{projectId:f.main.id,expectedVersion:'1.0.0'});
  assert.deepEqual((await states()).slice(0,2),['alpha cancelled','alpha cancelled']);
  release!();
  await until(async()=>(await states())[2]==='beta done'?true:undefined,'other queue delivered',10000);
  assert.deepEqual(await states(),['alpha cancelled','alpha cancelled','beta done']);
  await response(await f.request(f.admin,'/admin/plugins/inflight','PATCH',{enabled:false}),202);
  await settledAll(f);
  await f.db.pool.query(`INSERT INTO plugin_runtime_jobs(installation_id,generation,kind,module_key,payload,admitted,runnable)
    SELECT id,runtime_generation,'queues','beta','{}',true,false FROM plugin_installations WHERE key='inflight'`);
  await deploy(f,manifest('1.0.2',['alpha']),{projectId:f.main.id,expectedVersion:'1.0.1'});
  assert.equal((await states())[3],'beta pending');
  await response(await f.request(f.admin,'/admin/plugins/inflight','PATCH',{enabled:true}),202);
  await settledAll(f);
  assert.deepEqual(await states(),['alpha cancelled','alpha cancelled','beta done','beta cancelled']);
});

test('UI actions follow the right of their slot, and only project and issue actions tell the app who acted',async t=>{
  const f=await pluginFixture(t);
  const {state,base}=await remote(t,path=>path.startsWith('/ui/')?[200,{values:{}}]:undefined);
  const slots=['project.tab','global.page','admin.page','dashboard.widget','issue.panel'] as const;
  const modules=slots.map(slot=>({key:slot.replace('.','-'),slot,title,uiData:'/ui/data',uiActions:{go:'/ui/go'},
    ui:[{kind:'button',action:'go',text:title}]}));
  await deploy(f,remoteManifest(base,'tabs',{scopes:['write'],modules}));
  const app=await installation(f,'tabs');
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Груз'}),201);
  const context=(slot:string)=>({slot,...(slot==='project.tab'?{projectId:f.main.id}:slot==='issue.panel'?{projectId:f.main.id,issueId:issue.id}:{})});
  const call=(person:Fixture['admin'],slot:string,kind:'action'|'data',ctx:Record<string,unknown>=context(slot),id=app)=>
    f.request(person,'/plugins/ui/'+id+'/'+slot.replace('.','-'),'POST',
      {kind,version:'1.0.0',context:ctx,...(kind==='action'?{action:'go',values:{}}:{})});
  const matrix=async(person:Fixture['admin'])=>Object.fromEntries(await Promise.all(slots.map(async slot=>
    [slot,(await call(person,slot,'action')).status] as const)));
  assert.deepEqual(await matrix(f.admin),{'project.tab':200,'global.page':200,'admin.page':200,'dashboard.widget':200,'issue.panel':200});
  assert.deepEqual(await matrix(f.member),{'project.tab':200,'global.page':200,'admin.page':404,'dashboard.widget':200,'issue.panel':200});
  assert.deepEqual(await matrix(f.viewer),{'project.tab':403,'global.page':403,'admin.page':404,'dashboard.widget':403,'issue.panel':403});
  assert.deepEqual(await matrix(f.outsider),{'project.tab':404,'global.page':403,'admin.page':404,'dashboard.widget':403,'issue.panel':404});
  const listed=async(person:Fixture['admin'],slot:string)=>(await response<Page<{uiCanInvoke?:false}>>(
    await f.request(person,'/plugins/modules?slot='+slot),200)).items[0]!.uiCanInvoke;
  for (const slot of ['global.page','dashboard.widget']) {
    assert.equal(await listed(f.member,slot),undefined);
    assert.equal(await listed(f.outsider,slot),false);
  }
  for (const slot of slots) {
    state.calls.length=0;
    await response(await call(f.admin,slot,'action'),200);
    await response(await call(f.admin,slot,'data'),200);
    const [action,data]=state.calls;
    assert.deepEqual(action!.body.context,{...context(slot),...(slot==='project.tab' || slot==='issue.panel'?{accountId:f.admin.id}:{})},slot);
    assert.deepEqual(data!.body.context,context(slot),slot);
  }
  await response(await call(f.viewer,'admin.page','action',{slot:'admin.page',projectId:f.main.id}),400);
  await response(await call(f.viewer,'issue.panel','action',{slot:'global.page'}),404);
  await response(await call(f.viewer,'issue.panel','action',{slot:'issue.panel',projectId:f.main.id}),400);
  await response(await call(f.viewer,'project.tab','action',{slot:'project.tab'}),400);
  await response(await call(f.viewer,'dashboard.widget','action',{slot:'dashboard.widget',projectId:f.main.id}),400);
  await response(await call(f.member,'project.tab','action',{...context('project.tab'),accountId:f.admin.id}),400);

  // The right counts only in projects the app serves.
  const other=await f.project('ARCH');
  await deploy(f,remoteManifest(base,'narrow',{scopes:['write'],modules}),{projectId:other.id});
  const narrow=await installation(f,'narrow');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[other.id,f.member.id]);
  await response(await call(f.member,'global.page','action',context('global.page'),narrow),403);
  await response(await call(f.admin,'global.page','action',context('global.page'),narrow),200);

  await f.db.pool.query('UPDATE projects SET archived=true WHERE id=$1',[f.main.id]);
  await rejected(await call(f.member,'project.tab','action'),403,'FORBIDDEN');
  await response(await call(f.member,'global.page','action'),403);
  await f.db.pool.query('UPDATE projects SET archived=false WHERE id=$1',[f.main.id]);

  const settings=await response<Record<string,unknown>>(await f.request(f.admin,'/admin/policies'),200);
  await response(await f.request(f.admin,'/admin/policies','PUT',{...settings,dataRules:[{name:'Запрет',blocks:['apps'],
    projectIds:[f.main.id],classifications:[],exceptProjectIds:[],appKeys:['tabs']}]}),200);
  for (const slot of ['project.tab','issue.panel']) await response(await call(f.member,slot,'action'),404);
  await response(await call(f.member,'global.page','action'),403);
  const headers=bearer(state.lifecycle.find(({body})=>body.key==='tabs')!.body.apiToken as string);
  await response(await fetch(f.base+'/issues/'+issue.key,{headers}),404);
  await response(await fetch(f.base+f.list,{method:'POST',headers,body:'{"title":"x"}'}),404);
});

test('a disabled app and a closed IP allowlist stop every route of an app token',async t=>{
  withWebhookEnv(t,{TRUSTED_PROXY_HOST:'localhost'});
  const f=await pluginFixture(t);
  const {state,base}=await remote(t);
  await deploy(f,remoteManifest(base,'single',{scopes:['write'],triggers:{queues:[{key:'q',path:'/q'}],web:[{key:'receive',path:'/w'}]},
    sqlStore:{migrations:[{version:1,steps:[{operation:'createTable',table:'t',primaryKey:'id',columns:{id:'text'}}]}]}}));
  const headers=bearer(state.credentials.apiToken!);
  const post=(path:string,body:unknown,auth:Record<string,string>=headers)=>
    fetch(f.base+path,{method:'POST',headers:{'content-type':'application/json',...auth},body:JSON.stringify(body)});
  const hook=new URL((await response<{url:string}>(await post('/plugins/web-urls/receive',{}),201)).url).pathname.replace(/^\/api/,'');
  let row=0;
  const statuses=async()=>[await post(f.list,{title:'x'}),await post('/plugins/sql/query',{operation:'select',table:'t'}),
    await post('/plugins/sql/mutations',{operation:'insert',table:'t',row:{id:'Паллет '+row++}}),await post('/plugins/queues/q',{payload:{}}),
    await post('/plugins/web-urls/receive',{}),await post(hook,{},{})].map(result=>result.status);
  assert.deepEqual(await statuses(),[201,200,200,202,409,202]);
  await response(await f.request(f.admin,'/admin/plugins/single','PATCH',{enabled:false}),202);
  assert.deepEqual(await statuses(),[401,401,401,401,401,404]);
  await settledAll(f);
  await response(await f.request(f.admin,'/admin/plugins/single','PATCH',{enabled:true}),202);
  assert.deepEqual(await statuses(),[201,200,200,202,409,202]);
  const inside={'x-forwarded-for':'203.0.113.5',cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'};
  const settings=await response<object>(await fetch(f.base+'/admin/policies',{headers:inside}),200);
  await response(await fetch(f.base+'/admin/policies',{method:'PUT',headers:inside,body:JSON.stringify({...settings,ipAllowlist:['203.0.113.0/24']})}),200);
  assert.deepEqual(await until(async()=>{
    const now=await statuses();
    return now.every(status=>status===403)?now:undefined;
  },'allowlist applied',10000),[403,403,403,403,403,403]);
});

test('app service addresses inside the network are refused',async t=>{
  const f=await pluginFixture(t,{OUTBOUND_ALLOWLIST:''});
  for (const baseUrl of ['http://127.0.0.1:9','http://169.254.169.254','http://[::1]:9','http://10.0.0.1','http://localhost:9'])
    await rejected(await f.request(f.admin,'/admin/plugins','POST',{consent:true,manifest:remoteManifest(baseUrl,'ssrf')}),400,'PLUGIN_ORIGIN');
  for (const baseUrl of ['file:///etc/passwd','http://user:p@example.test'])
    await rejected(await f.request(f.admin,'/admin/plugins','POST',{consent:true,manifest:remoteManifest(baseUrl,'ssrf')}),400,'INVALID_INPUT');
});

test('a repeated app request answers that it exists, even at the daily limit',async t=>{
  const f=await pluginFixture(t,{PLUGIN_REQUESTS_PER_DAY:'5'});
  const ask=(name:string)=>f.request(f.member,'/plugins/requests','POST',{name,description:'Нужен складу'});
  assert.deepEqual((await Promise.all([ask('Один'),ask('Один'),ask('один')])).map(result=>result.status).sort(),[201,409,409]);
  assert.deepEqual((await Promise.all(Array.from({length:8},(_,n)=>ask('Плагин '+n)))).map(result=>result.status).sort(),
    [201,201,201,201,429,429,429,429]);
  await rejected(await ask('Ещё'),429,'PLUGIN_REQUEST_RATE');
  await rejected(await ask('Один'),409,'PLUGIN_REQUEST_EXISTS');
  await rejected(await ask('ОДИН'),409,'PLUGIN_REQUEST_EXISTS');
  assert.equal((await f.db.pool.query('SELECT FROM plugin_requests')).rowCount,5);
  const {rows:[mail]}=await f.db.pool.query<{n:number}>(
    "SELECT count(*)::int AS n FROM notifications WHERE user_id=$1 AND system_notice='plugins.request.pending'",[f.admin.id]);
  assert.equal(mail!.n,5);
  await response(await f.request(f.viewer,'/plugins/requests','POST',{name:''}),400);
});

test('paging by long text and links returns every issue once in both directions',async t=>{
  const f=await pluginFixture(t);
  for (const kind of ['textarea','url','text']) {
    const {rows:[field]}=await f.db.pool.query<{id:string}>(
      'INSERT INTO customfield_definitions(name,kind,owner_project_id) VALUES($1,$2,NULL) RETURNING id',['Поле '+kind,kind]);
    const size=kind==='text'?200:1200;
    for (let n=0;n<12;n++) {
      const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:kind+n}),201);
      if (n%5!==4) await f.db.pool.query(
        "INSERT INTO customfield_values(issue_id,field_id,value,text_value) VALUES($1,$2,to_jsonb($3::text),$3)",
        [issue.id,field!.id,['Ё','a','Я'][n%3]+Buffer.alloc(size,issue.id).toString('base64').slice(0,size)+n]);
    }
  }
  const total=(await f.db.pool.query('SELECT FROM issues')).rowCount;
  const {rows:fields}=await f.db.pool.query<{id:string;kind:string}>("SELECT id,kind FROM customfield_definitions WHERE name LIKE 'Поле %'");
  for (const {id,kind} of fields) for (const direction of ['ASC','DESC']) for (const [condition,count] of [
    ['',total],['cf['+id+'] != "x" AND ',10],['cf['+id+'] IS NOT EMPTY AND ',10]] as const) {
    const seen:string[]=[];
    let cursor:string|null=null;
    do {
      const page:Page<{id:string}>&{count:number}=await response(await f.request(f.viewer,'/query/search?'+new URLSearchParams({
        q:condition+'project = SHIP ORDER BY cf['+id+'] '+direction,limit:'5',...(cursor?{cursor}:{})})),200);
      assert.equal(page.count,count);
      seen.push(...page.items.map(item=>item.id));
      cursor=page.nextCursor;
    } while (cursor);
    assert.equal(seen.length,count,[kind,direction,condition].join(' '));
    assert.equal(new Set(seen).size,count);
  }
});
