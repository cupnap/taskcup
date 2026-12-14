import assert from 'node:assert/strict';
import {createHmac, hkdfSync} from 'node:crypto';
import {createServer} from 'node:http';
import {test, type TestContext} from 'node:test';
import {issueFixture, rejected, response} from './issues-fixture';
import {until, withWebhookEnv} from './fixtures/webhooks';

type Callback = {id:string; event:string; apiToken?:string; sharedSecret?:string};
type Job = {id:string; status:string; attempts:number; errorCode:string|null};
type Item = {id:string; key:string; accountId:string; enabled:boolean; errorCode:string|null; projects:{id:string; key:string}[]|null};
const base='/admin/plugins';
const module={slot:'project.tab',key:'dispatch',url:'/panel.html',title:{ru:'Сводка',en:'Dispatch'}};
const signingKey=(root:string,purpose:string)=>Buffer.from(hkdfSync('sha256',root,'','taskcup/plugins/v1/'+purpose,32));

async function fixture(t:TestContext) {
  withWebhookEnv(t);
  const f=await issueFixture(t);
  const callbacks:Callback[]=[];
  const signed:{raw:string; signature:string; purpose:string}[]=[];
  let onCallback=(job:Callback):Promise<number>|number=>job.id?204:400;
  const remote=createServer(async (req,res)=>{
    const chunks:Buffer[]=[];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw=Buffer.concat(chunks).toString();
    const body=JSON.parse(raw) as Callback;
    const purpose=req.url==='/events'?'webhook':'lifecycle';
    signed.push({raw,signature:String(req.headers['x-taskcup-signature']),purpose});
    if (purpose==='lifecycle') callbacks.push(body);
    res.writeHead(purpose==='webhook'?204:await onCallback(body)).end();
  });
  await new Promise<void>(resolve=>remote.listen(0,'127.0.0.1',resolve));
  t.after(async ()=>{
    remote.closeAllConnections();
    await new Promise<void>(resolve=>remote.close(()=>resolve()));
  });
  const port=remote.address();
  assert.ok(port && typeof port==='object');
  const manifest={schemaVersion:1,kind:'remote',key:'fleet-board',name:'Движение бригад',
    author:'Диспетчерская',description:'Маршруты и выезды',version:'1.2.0',baseUrl:'http://127.0.0.1:'+port.port,
    modules:[module],scopes:['read','write'],events:['issue.created']};
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const input={manifest,projectId:f.main.id,consent:true};
  async function wait(result:Response,actor=f.admin) {
    const op=await response<Job>(result,202);
    return until(async ()=>{
      const job=await response<Job>(await f.request(actor,base+'/operations/'+op.id),200);
      return job.status==='pending'?undefined:job;
    },'plugin operation finished',16000);
  }
  async function install() {
    assert.equal((await wait(await f.request(f.admin,base,'POST',input))).status,'done');
  }
  const change=(enabled:boolean)=>f.request(f.admin,base+'/'+manifest.key,'PATCH',{enabled});
  const update=()=>f.request(f.admin,base,'POST',{...input,expectedVersion:manifest.version,manifest:{...manifest,version:'1.3.0'}});
  const bearer=(token:string,path:string,method='GET',data?:unknown)=>fetch(f.base+path,{method,
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)});
  const catalog=async(actor=f.admin)=>(await response<{items:Item[]}>(await f.request(actor,base),200)).items;
  const modules=(actor=f.member,project=f.main.id)=>f.request(actor,'/plugins/modules?slot=project.tab&projectId='+project);
  async function bridge() {
    const {items:[item]}=await response<{items:{installationId:string;bridgeGrant:string}[]}>(await modules(),200);
    assert.ok(item);
    return (path:string,method='GET',data?:unknown)=>fetch(f.base+path,{method,headers:{
      cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json',
      'x-taskcup-plugin':item.installationId,'x-taskcup-plugin-grant':item.bridgeGrant,
    },body:data===undefined?undefined:JSON.stringify(data)});
  }
  return {f,input,callbacks,signed,install,wait,change,update,bearer,catalog,modules,bridge,
    intercept:(handler:typeof onCallback)=>{onCallback=handler;}};
}

test('bridge and bearer stay within consented projects for direct routes, lists and TQL',async t=>{
  const x=await fixture(t);
  await x.install();
  const {f}=x;
  const other=await f.project('OTHR',f.member);
  const foreign=await response<{key:string}>(await f.request(f.member,'/projects/'+other.id+'/issues','POST',{title:'Чужой бюджет поставок'}),201);
  const local=await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'График поставок'}),201);
  const [item]=await x.catalog();
  await response(await f.request(f.admin,'/projects/'+other.id+'/members','POST',{userId:item!.accountId,role:'member'}),201);
  const relay=await x.bridge();
  const bot=x.bearer.bind(null,x.callbacks[0]!.apiToken!);
  for (const request of [relay,bot]) {
    await response(await request('/issues/'+foreign.key),404);
    await response(await request('/issues/'+foreign.key+'/comments','POST',{body:'Акт принят'}),404);
    await response(await request('/projects/'+other.id),404);
    await response(await request('/issues/'+local.key),200);
    await response(await request('/issues/'+local.key+'/comments','POST',{body:'Акт принят'}),201);
    assert.deepEqual((await response<{items:{key:string}[]}>(await request('/projects'),200)).items.map(p=>p.key),['SHIP']);
    assert.deepEqual((await response<{items:{key:string}[]}>(await request('/query/search'),200)).items.map(i=>i.key),[local.key]);
    const absent=await response(await request('/issues/OTHR-999999'),404);
    assert.deepEqual(await response(await request('/issues/'+foreign.key),404),absent);
  }
});

test('project administrators can select several projects, while site-wide installation requires a system administrator',async t=>{
  const x=await fixture(t);
  const {f}=x;
  const branch=await f.project('WEST',f.member);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/members','POST',{userId:f.member.id,role:'admin'}),201);
  const other=await f.project('OTHR',f.outsider);
  const input={manifest:x.input.manifest,consent:true};
  await response(await f.request(f.member,base,'POST',input),403);
  await response(await f.request(f.admin,base,'POST',{...input,projectIds:[]}),400);
  await response(await f.request(f.member,base,'POST',{...input,projectIds:[branch.id,other.id]}),404);
  assert.equal((await x.wait(await f.request(f.member,base,'POST',{...input,projectIds:[f.main.id,branch.id]}),f.member)).status,'done');
  assert.deepEqual((await x.catalog(f.member))[0]?.projects?.map(p=>p.key).sort(),['SHIP','WEST']);
  await response(await f.request(f.outsider,base+'/fleet-board','PATCH',{enabled:false}),404);
  const site={...input,manifest:{...input.manifest,key:'site-dispatch'}};
  assert.equal((await x.wait(await f.request(f.admin,base,'POST',site))).status,'done');
  const bot=x.bearer.bind(null,x.callbacks.at(-1)!.apiToken!);
  assert.deepEqual((await response<{items:{key:string}[]}>(await bot('/projects'),200)).items.map(p=>p.key).sort(),['OTHR','SHIP','WEST']);
  assert.deepEqual((await x.catalog(f.member)).map(p=>p.key),['fleet-board']);
});

test('plugin credentials cannot use account, sessions, tokens or personal mail routes',async t=>{
  const x=await fixture(t);
  await x.install();
  const routes:[string,string,unknown?][]=[
    ['PATCH','/profile',{name:'Изменённое имя',language:'en',theme:'dark'}],['GET','/profile'],
    ['POST','/profile/password',{}],['POST','/auth/logout',{}],['GET','/profile/tokens'],
    ['GET','/mail/preferences'],['PUT','/mail/preferences',{}],['GET','/mail/status'],
    ['GET','/mail/verification'],['POST','/mail/verification/request',{}],['POST','/mail/verification/confirm',{}],
    ['GET','/profile/mfa'],['POST','/profile/mfa/totp/setup',{}],['DELETE','/profile/mfa/totp',{}],['GET','/profile/mfa/passkeys'],
    ['POST','/profile/mfa/passkeys/options',{}],['GET','/profile/sessions'],['DELETE','/profile/sessions/others'],
    ['GET','/auth/admin/verify'],['POST','/auth/admin/verify',{password:'Пароль администратора 2026'}],['DELETE','/auth/admin/verify'],
  ];
  for (const request of [await x.bridge(),x.bearer.bind(null,x.callbacks[0]!.apiToken!)])
    for (const [method,path,data] of routes)
      assert.equal((await request(path,method,data)).status,403,method+' '+path);
  assert.equal((await response<{name:string}>(await x.f.request(x.f.member,'/profile'),200)).name,'Ведущий Карандашей');
});

test('in-flight update stages a live token, survives disable and restores the confirmed token on enable',async t=>{
  const x=await fixture(t);
  await x.install();
  const old=x.callbacks[0]!.apiToken!;
  let resolve!:(status:number)=>void;
  const promise=new Promise<number>(complete=>{resolve=complete;});
  x.intercept(job=>job.event==='updated'?promise:204);
  try {
    const update=await x.update();
    const inFlight=await until(()=>x.callbacks.find(job=>job.event==='updated'),'update callback in flight');
    const next=inFlight.apiToken!;
    assert.notEqual(next,old);
    await response(await x.bearer(next,x.f.list),200);
    await response(await x.bearer(old,x.f.list),200);
    const disabled=await x.change(false);
    assert.equal(disabled.status,202);
    await response(await x.bearer(next,x.f.list),401);
    resolve(204);
    assert.equal((await x.wait(update)).status,'done');
    assert.equal((await x.wait(disabled)).status,'done');
    assert.equal((await x.wait(await x.change(true))).status,'done');
    await response(await x.bearer(next,x.f.list),200);
    await response(await x.bearer(old,x.f.list),401);
  } finally { resolve(204); }
});

test('a project archived during installation gets activation retries and a compensating uninstall',async t=>{
  const x=await fixture(t);
  x.intercept(async job=>{
    if (job.event==='installed') await x.f.db.pool.query('UPDATE projects SET archived=true WHERE id=$1',[x.f.main.id]);
    return 204;
  });
  const failure=await x.wait(await x.f.request(x.f.admin,base,'POST',x.input));
  assert.equal(failure.errorCode,'PLUGIN_ACTIVATION_FAILED');
  assert.deepEqual(x.callbacks.map(job=>job.event),['installed','uninstalled']);
  assert.ok(failure.attempts>=3);
  assert.deepEqual(await x.catalog(),[]);
  await response(await x.bearer(x.callbacks[0]!.apiToken!,x.f.list),401);
});

test('an archived project during an acknowledged update disables the installation and compensates remotely',async t=>{
  const x=await fixture(t);
  await x.install();
  x.intercept(async job=>{
    if (job.event==='updated') await x.f.db.pool.query('UPDATE projects SET archived=true WHERE id=$1',[x.f.main.id]);
    return 204;
  });
  const failed=await x.wait(await x.update());
  assert.equal(failed.errorCode,'PLUGIN_ACTIVATION_FAILED');
  assert.ok(failed.attempts>=3);
  assert.deepEqual(x.callbacks.map(job=>job.event),['installed','updated','disabled']);
  assert.equal((await x.catalog())[0]?.enabled,false);
  assert.equal((await x.catalog())[0]?.errorCode,'PLUGIN_ACTIVATION_FAILED');
  for (const job of x.callbacks.filter(job=>job.apiToken))
    await response(await x.bearer(job.apiToken!,x.f.list),401);
  await x.f.db.pool.query('UPDATE projects SET archived=false WHERE id=$1',[x.f.main.id]);
  await rejected(await x.change(true),409,'PLUGIN_ACTIVATION_FAILED');
});

test('a transient activation failure after a callback retries locally without delivering the callback twice',async t=>{
  const x=await fixture(t);
  x.intercept(async job=>{
    if (job.event==='installed') await x.f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[x.f.admin.id]);
    return 204;
  });
  const result=await x.f.request(x.f.admin,base,'POST',x.input);
  await until(async ()=>(await x.f.db.pool.query("SELECT 1 FROM plugin_operations WHERE error_code='PLUGIN_ACTIVATION_FAILED'")).rowCount||undefined,
    'first activation failed');
  await x.f.db.pool.query('UPDATE users SET active=true WHERE id=$1',[x.f.admin.id]);
  const done=await x.wait(result);
  assert.equal(done.status,'done');
  assert.ok(done.attempts>=2);
  assert.deepEqual(x.callbacks.map(job=>job.event),['installed']);
  await response(await x.bearer(x.callbacks[0]!.apiToken!,x.f.list),200);
});

test('project webhook administrators cannot modify, rotate or delete a plugin-owned subscription',async t=>{
  const x=await fixture(t);
  await x.install();
  assert.equal((await x.wait(await x.change(false))).status,'done');
  const {f}=x;
  const admin=await f.user('Пётр Админов');
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/members','POST',{userId:admin.id,role:'admin'}),201);
  const path='/projects/'+f.main.id+'/webhooks';
  const {items:[hook]}=await response<{items:{id:string}[]}>(await f.request(admin,path),200);
  const endpoint=path+'/'+hook!.id;
  for (const [url,method,body] of [[endpoint,'PATCH',{enabled:true}],[endpoint+'/rotate','POST',{}],[endpoint,'DELETE']] as const) {
    const error=await response<{error:{code:string;message:string}}>(await f.request(admin,url,method,body),409);
    assert.equal(error.error.code,'WEBHOOK_PLUGIN_MANAGED');
    assert.match(error.error.message,/\/admin\/plugins.*fleet-board/);
  }
  assert.equal((await x.wait(await x.change(true))).status,'done');
  await response(await f.request(admin,endpoint),200);
});

test('a scope-free installation can use its own KV over bearer and bridge',async t=>{
  const x=await fixture(t);
  const {f}=x;
  const input={...x.input,manifest:{...x.input.manifest,events:[],scopes:[]}};
  assert.equal((await x.wait(await f.request(f.admin,base,'POST',input))).status,'done');
  const bearer=x.bearer.bind(null,x.callbacks[0]!.apiToken!);
  const bridge=await x.bridge();
  const path='/plugins/storage/dispatch';
  const value={notice:'Смена приняла маршрут',closed:false};
  await response(await bearer(path,'PUT',{value}),204);
  assert.deepEqual(await response(await bridge(path),200),{value});
  await response(await bridge(path,'PUT',{value:null}),204);
  assert.deepEqual(await response(await bearer(path),200),{value:null});
  await response(await bridge(path,'DELETE'),204);
  await response(await bearer(path),404);
  for (const request of [bearer,bridge]) await response(await request('/projects'),403);
});

test('manually disabled service accounts remain disabled and their reason is visible in the catalog',async t=>{
  const x=await fixture(t);
  await x.install();
  const [item]=await x.catalog();
  await response(await x.f.request(x.f.admin,'/service-accounts/'+item!.accountId,'PATCH',{active:false}),200);
  assert.equal((await x.catalog())[0]?.errorCode,'PLUGIN_ACCOUNT_DISABLED');
  assert.deepEqual((await response<{items:unknown[]}>(await x.modules(),200)).items,[]);
  assert.equal((await x.wait(await x.change(false))).status,'done');
  await rejected(await x.change(true),409,'PLUGIN_ACCOUNT_DISABLED');
  assert.equal((await x.catalog())[0]?.enabled,false);
  await response(await x.bearer(x.callbacks[0]!.apiToken!,x.f.list),401);
});

test('automatic rotation sends a provisioned replacement and keeps the previous credential through the overlap',async t=>{
  const x=await fixture(t);
  await x.install();
  const old=x.callbacks[0]!.apiToken!;
  const [item]=await x.catalog();
  await x.f.db.pool.query("UPDATE api_tokens SET expires_at=now()+interval '2 days' WHERE owner_id=$1",[item!.accountId]);
  const next=await until(()=>x.callbacks.find(job=>job.event==='updated'),'scheduled rotation',8000);
  await response(await x.bearer(next.apiToken!,x.f.list),200);
  const done=await until(async ()=>{
    const job=await response<Job>(await x.f.request(x.f.admin,base+'/operations/'+next.id),200);
    return job.status==='done'?job:undefined;
  },'rotation confirmed');
  assert.equal(done.errorCode,null);
  await response(await x.bearer(old,x.f.list),200);
  await x.f.db.pool.query("UPDATE plugin_installations SET previous_token_until=now()-interval '1 second' WHERE id=$1",[item!.id]);
  await response(await x.bearer(old,x.f.list),401);
  await response(await x.bearer(next.apiToken!,x.f.list),200);
});

test('context JWT, lifecycle callbacks and event webhooks use disjoint signing purposes',async t=>{
  const x=await fixture(t);
  await x.install();
  await response(await x.f.request(x.f.admin,x.f.list,'POST',{title:'Сверить маршрут поставок'}),201);
  const root=x.callbacks[0]!.sharedSecret!;
  const {items:[item]}=await response<{items:{contextToken:string}[]}>(await x.modules(),200);
  const [header,payload,proof]=item!.contextToken.split('.');
  for (const purpose of ['context','lifecycle','webhook']) {
    const signature=createHmac('sha256',signingKey(root,purpose)).update(header+'.'+payload).digest('base64url');
    assert.equal(signature===proof,purpose==='context',purpose);
  }
  await until(()=>x.signed.some(message=>message.purpose==='webhook')||undefined,'webhook signed');
  for (const message of x.signed) {
    const [stamp,signature]=message.signature.split(',');
    for (const purpose of ['context','lifecycle','webhook']) {
      const proof='v1='+createHmac('sha256',signingKey(root,purpose)).update(stamp!.slice(2)+'.'+message.raw).digest('hex');
      assert.equal(proof===signature,purpose===message.purpose,purpose+' vs '+message.purpose);
    }
  }
});

test('invalid plugin administration and install proof input use the public error envelope',async t=>{
  const x=await fixture(t);
  const {f}=x;
  for (const url of ['ftp://example.test/manifest.json','%%%','http://169.254.169.254/latest','http://127.0.0.1:1/manifest.json'])
    await response(await f.request(f.admin,base+'/preview','POST',{url}),400);
  await response(await f.request(f.admin,base+'/unknown','PATCH',{enabled:true}),404);
  await response(await f.request(f.admin,base+'/..%2F','PATCH',{enabled:true}),400);
  await response(await f.request(f.admin,base+'/archives','POST',{file:'x'}),400);
  const upload=(form:FormData)=>fetch(f.base+base+'/archives',{method:'POST',headers:{
    cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1',
  },body:form});
  const withField=new FormData();
  withField.append('extra','План смены');
  withField.append('file',new Blob(['archive']),'dispatch.zip');
  const multiple=new FormData();
  multiple.append('file',new Blob(['first archive']),'dispatch.zip');
  multiple.append('file',new Blob(['second archive']),'warehouse.zip');
  await response(await upload(withField),400);
  await response(await upload(multiple),400);
  await response(await f.request(f.admin,'/plugins/frames/xx/yy?slot=admin.page&version=1'),400);
  await response(await f.request(f.admin,'/plugins/modules?slot=issue.panel&projectId='+f.main.id+'&issueId=00000000-0000-0000-0000-000000000000'),404);
  await response(await f.request(f.admin,base,'POST',{...x.input,manifest:{...x.input.manifest,scopes:['read','read']}}),400);
  await response(await f.request(f.member,'/plugins/storage/abc'),403);
  await response(await fetch(f.base+'/issues/SHIP-1',{
    headers:{cookie:f.member.cookie,'x-taskcup-plugin':'not-a-uuid'},
  }),400);
  await response(await fetch(f.base+'/plugins/verify-install',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({digest:'a'.repeat(64),proof:'999999999999.'+'b'.repeat(64)}),
  }),401);
  for (const bad of [{digest:'A'.repeat(64),proof:'1.'+'b'.repeat(64)},'x',[]]) {
    await response(await fetch(f.base+'/plugins/verify-install',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(bad)}),400);
  }
});

test('a queued enable cannot reopen a plugin after an in-flight update was compensated',async t=>{
  const x=await fixture(t);
  await x.install();
  let release!:(status:number)=>void;
  const acknowledged=new Promise<number>(resolve=>{release=resolve;});
  x.intercept(job=>job.event==='updated'?acknowledged:204);
  try {
    const update=await x.update();
    await until(()=>x.callbacks.find(job=>job.event==='updated'),'update callback');
    const disabled=await x.change(false);
    const enabled=await x.change(true);
    assert.equal(disabled.status,202);
    assert.equal(enabled.status,202);
    await x.f.db.pool.query('UPDATE projects SET archived=true WHERE id=$1',[x.f.main.id]);
    release(204);
    assert.equal((await x.wait(update)).errorCode,'PLUGIN_ACTIVATION_FAILED');
    assert.equal((await x.wait(disabled)).status,'done');
    assert.equal((await x.wait(enabled)).errorCode,'PLUGIN_ACTIVATION_FAILED');
    assert.deepEqual(x.callbacks.map(job=>job.event),['installed','updated','disabled','disabled']);
    assert.equal((await x.catalog())[0]?.enabled,false);
  } finally { release(204); }
});
