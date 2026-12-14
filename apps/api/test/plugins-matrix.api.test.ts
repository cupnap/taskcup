import assert from 'node:assert/strict';
import { createHash, createHmac, hkdfSync } from 'node:crypto';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { createApp } from '../src/bootstrap';
import { issueFixture, response } from './issues-fixture';
import { until, withWebhookEnv } from './fixtures/webhooks';

async function fixture(t:TestContext, holdFirstInstall=false) {
  withWebhookEnv(t,{WEBHOOK_RETRY_BASE_MS:'60000'});
  const f=await issueFixture(t);
  const callbacks:{id:string; event:string;apiToken?:string;sharedSecret?:string}[]=[];
  const signatures:boolean[]=[];
  const installProofs:{digest:string;proof:string}[]=[];
  const events:string[]=[];
  // Both hosts run exclusively in the Compose tools container and never leave its loopback network.
  const remote=createServer(async (req,res)=>{
    const chunks:Buffer[]=[];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw=Buffer.concat(chunks).toString();
    const body=JSON.parse(raw);
    if (body.event==='installed') installProofs.push({
      digest:createHash('sha256').update(raw).digest('hex'),proof:String(req.headers['x-taskcup-install-proof']),
    });
    const installed=callbacks.find(message=>message.sharedSecret);
    const key=installed?.sharedSecret??body.sharedSecret;
    const [stamp,signature]=String(req.headers['x-taskcup-signature']).split(',');
    signatures.push(signature==='v1='+createHmac('sha256',Buffer.from(hkdfSync('sha256',key,'','taskcup/plugins/v1/'+(req.url==='/events'?'webhook':'lifecycle'),32))).update(stamp!.slice(2)+'.'+raw).digest('hex'));
    if (req.url==='/events') {
      events.push(body.id);
      res.writeHead(503).end();
    } else {
      callbacks.push(body);
      if (holdFirstInstall && callbacks.length===1) return;
      res.writeHead(204).end();
    }
  });
  await new Promise<void>(resolve=>remote.listen(0,'127.0.0.1',resolve));
  t.after(async ()=>{ remote.closeAllConnections(); await new Promise<void>(resolve=>remote.close(()=>resolve())); });
  const port=remote.address();
  assert.ok(port && typeof port==='object');
  const manifest={schemaVersion:1,kind:'remote',baseUrl:'http://127.0.0.1:'+port.port,key:'fleet-board',
    name:'Движение бригад',author:'Диспетчерская',description:'Смена и выезды бригады',version:'1.2.0',
    modules:[],events:['issue.created'],scopes:['read']};
  const input={manifest,projectId:f.main.id,consent:true};
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const base='/admin/plugins';
  const operation=async (res:Response)=>{
    const op=await response<{id:string}>(res,202);
    const done=await until(async ()=>{
      const job=await response<{status:string;errorCode:string|null}>(await f.request(f.admin,base+'/operations/'+op.id),200);
      return job.status==='pending'?undefined:job;
    },'operation completed',10000);
    assert.equal(done.status,'done',done.errorCode??'operation');
  };
  const mutate=(method:string,body:unknown)=>f.request(f.admin,base+'/'+manifest.key,method,body);
  const bearer=(path:string,method='GET',data?:unknown)=>fetch(f.base+path,{method,
    headers:{authorization:'Bearer '+callbacks.filter(job=>job.apiToken).at(-1)?.apiToken,'content-type':'application/json'},
    body:data===undefined?undefined:JSON.stringify(data)});
  return {f,base,input,manifest,callbacks,signatures,events,installProofs,operation,mutate,bearer};
}

test('two API replicas reserve one key, create one account and reject duplicate consent',async t=>{
  const {f,base,input,callbacks,signatures,operation}=await fixture(t);
  const replica=await createApp();
  await replica.listen(0,'127.0.0.1');
  try {
    const [one,two]=await Promise.all([f.request(f.admin,base,'POST',input),
      fetch((await replica.getUrl())+'/api'+base,{method:'POST',headers:{cookie:f.admin.cookie,origin:'http://taskcup.test',
        'x-taskcup-request':'1','content-type':'application/json'},body:JSON.stringify(input)})]);
    assert.deepEqual([one.status,two.status].sort(),[202,409]);
    await operation(one.status===202?one:two);
    await response(await f.request(f.admin,base,'POST',input),409);
    assert.deepEqual(callbacks.map(c=>c.event),['installed']);
    assert.deepEqual(signatures,[true]);
    assert.equal((await f.db.pool.query('SELECT FROM users WHERE service_account')).rowCount,1);
  } finally { await replica.close(); }
});

test('previewing wider scopes preserves old access until consent and atomically rotates the bot token',async t=>{
  const {f,base,input,manifest,callbacks,operation,bearer}=await fixture(t);
  await operation(await f.request(f.admin,base,'POST',input));
  const before=callbacks[0]!.apiToken;
  const issue=await response<{key:string}>(await f.request(f.admin,f.list,'POST',{title:'Дежурная смена'}),201);
  const comment='/issues/'+issue.key+'/comments';
  const update={...manifest,version:'1.3.0',scopes:['read','write']};
  await response(await f.request(f.admin,base+'/preview','POST',{manifest:update}),201);
  await response(await f.request(f.admin,base,'POST',{...input,manifest:update,expectedVersion:manifest.version,consent:false}),400);
  await response(await bearer(comment,'POST',{body:'Принято диспетчером'}),403);
  await operation(await f.request(f.admin,base,'POST',{...input,manifest:update,expectedVersion:manifest.version}));
  assert.equal(Object.hasOwn(callbacks.at(-1)!,'sharedSecret'),false,'a stored signing secret is never reissued on update');
  await response(await bearer(comment,'POST',{body:'Принято диспетчером'}),201);
  await response(await fetch(f.base+comment,{headers:{authorization:'Bearer '+before}}),401);
  assert.equal((await f.db.pool.query('SELECT FROM users WHERE service_account')).rowCount,1);
});

test('disable cancels a queued retry and suspends the token, enable restores only future deliveries',async t=>{
  const {f,base,input,manifest,callbacks,signatures,events,operation,mutate,bearer}=await fixture(t);
  await operation(await f.request(f.admin,base,'POST',input));
  await response(await f.request(f.admin,f.list,'POST',{title:'Направить технику на склад'}),201);
  const first=await until(async ()=>(await f.db.pool.query<{id:string}>("SELECT id FROM webhook_deliveries WHERE status='retry'")).rows[0],'queued retry');
  await operation(await mutate('PATCH',{enabled:false}));
  await response(await bearer(f.list),401);
  assert.equal((await f.db.pool.query('SELECT status FROM webhook_deliveries WHERE id=$1',[first.id])).rows[0]?.status,'cancelled');
  await response(await f.request(f.admin,f.list,'POST',{title:'Событие во время отключения'}),201);
  await operation(await mutate('PATCH',{enabled:true}));
  await response(await bearer(f.list),200);
  await response(await f.request(f.admin,f.list,'POST',{title:'Проверить поступление после включения'}),201);
  await until(()=>events.length===2||undefined,'second event delivered');
  assert.equal(new Set(events).size,2);
  assert.deepEqual(callbacks.map(c=>c.event),['installed','disabled','enabled']);
  assert.ok(signatures.every(Boolean));
  const list=await response<{items:{key:string}[]}>(await f.request(f.admin,base),200);
  assert.equal(list.items[0]?.key,manifest.key);
});

test('uninstall during an authenticated read revokes the next request and removes delivery credentials',async t=>{
  const {f,base,input,operation,mutate,bearer}=await fixture(t);
  await operation(await f.request(f.admin,base,'POST',input));
  const issue=await response<{key:string}>(await f.request(f.admin,f.list,'POST',{title:'Заблокированная выборка'}),201);
  const lock=await f.db.pool.connect();
  try {
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE issue_comments IN ACCESS EXCLUSIVE MODE');
    const pending=bearer('/issues/'+issue.key+'/comments');
    await until(async ()=>(await f.db.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%issue_comments%'")).rowCount||undefined,'authenticated read in flight');
    await response(await mutate('DELETE',{confirm:false}),400);
    const removal=await mutate('DELETE',{confirm:true});
    assert.equal(removal.status,202);
    await response(await bearer(f.list),401);
    await lock.query('COMMIT');
    assert.ok([200,401,404].includes((await pending).status));
    await operation(removal);
  } finally { lock.release(true); }
  assert.equal((await f.db.pool.query('SELECT FROM users WHERE active AND service_account')).rowCount,0);
  assert.equal((await f.db.pool.query('SELECT FROM webhook_subscriptions')).rowCount,0);
  assert.equal((await f.db.pool.query("SELECT FROM integration_secrets WHERE namespace LIKE 'plugin%' OR namespace='webhook'")).rowCount,0);
});

test('a remote service verifies first contact against the configured Taskcup before trusting the new shared secret',async t=>{
  const {f,base,input,installProofs,operation}=await fixture(t);
  await operation(await f.request(f.admin,base,'POST',input));
  const proof=installProofs[0]!;
  const verify=(data:unknown)=>fetch(f.base+'/plugins/verify-install',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify(data)});
  assert.equal((await verify(proof)).status,204);
  assert.equal((await verify({...proof,digest:'a'.repeat(64)})).status,401);
  assert.equal((await verify({proof:'unrecognized'})).status,400);
});

test('a restarted lifecycle worker reclaims one unfinished installation with the original callback identity',async t=>{
  const {f,base,input,callbacks}=await fixture(t,true);
  const {id}=await response<{id:string}>(await f.request(f.admin,base,'POST',input),202);
  await until(()=>callbacks[0]||undefined,'in-flight install callback');
  const {PluginWorker}=await import('../src/modules/plugins/worker');
  await f.app.get(PluginWorker).onModuleDestroy();
  assert.equal((await f.db.pool.query('SELECT FROM users WHERE service_account')).rowCount,0);
  // Advance the durable lease deadline before starting a fresh application replica.
  await f.db.pool.query('UPDATE plugin_operations SET available_at=now() WHERE id=$1',[id]);
  const replica=await createApp();
  await replica.listen(0,'127.0.0.1');
  try {
    await until(async()=>(await f.db.pool.query("SELECT FROM plugin_operations WHERE id=$1 AND status='done'",[id])).rowCount||undefined,'reclaimed operation');
    assert.deepEqual(callbacks.map(job=>job.id),[id,id]);
    assert.ok(callbacks[0]?.apiToken===callbacks[1]?.apiToken);
    assert.equal((await f.db.pool.query('SELECT FROM users WHERE service_account')).rowCount,1);
    assert.equal((await f.db.pool.query('SELECT FROM webhook_subscriptions')).rowCount,1);
  } finally {await replica.close();}
});

test('installation needs a verified administrator, while lifecycle credentials are issued without one and manual tokens still need it',async t=>{
  const {f,base,input,callbacks,bearer}=await fixture(t);
  await f.db.pool.query('UPDATE account_security_policy SET admin_reauth_minutes=5');
  const {error}=await response<{error:{code:string}}>(await f.request(f.admin,base,'POST',input),403);
  assert.equal(error.code,'ADMIN_VERIFICATION_REQUIRED');
  await f.db.pool.query("UPDATE sessions SET admin_verified_until=now()+interval '5 minutes' WHERE user_id=$1",[f.admin.id]);
  await response(await f.request(f.admin,base,'POST',input),202);
  await f.db.pool.query("UPDATE sessions SET admin_verified_until=now()-interval '1 second' WHERE user_id=$1",[f.admin.id]);
  const installed=await until(async ()=>{
    const {rows:[row]}=await f.db.pool.query<{account:string}>('SELECT account_id AS account FROM plugin_installations WHERE enabled');
    return row && callbacks.some(job=>job.apiToken) ? row : undefined;
  },'installation enabled',10000);
  const issue=await response<{key:string}>(await f.request(f.admin,f.list,'POST',{title:'Выезд бригады на подстанцию'}),201);
  await response(await bearer('/issues/'+issue.key),200);
  const manual=(scopes:string[])=>f.request(f.admin,'/service-accounts/'+installed.account+'/tokens','POST',{name:'Ручной ключ диспетчера',scopes,days:30});
  assert.equal((await response<{error:{code:string}}>(await manual(['read']),403)).error.code,'ADMIN_VERIFICATION_REQUIRED');
  await f.db.pool.query("UPDATE sessions SET admin_verified_until=now()+interval '5 minutes' WHERE user_id=$1",[f.admin.id]);
  assert.equal((await response<{error:{code:string}}>(await manual(['system:admin']),400)).error.code,'TOKEN_SCOPE_FORBIDDEN');
  await response(await manual(['read']),201);
});

test('project data policy suppresses a pending plugin delivery and permits future events after an exception',async t=>{
  const {f,base,input,operation,events}=await fixture(t);
  await operation(await f.request(f.admin,base,'POST',input));
  await response(await f.request(f.member,f.list,'POST',{title:'Акт перед ограничением доступа'}),201);
  const retry=await until(async()=>(await f.db.pool.query<{id:string}>(
    "SELECT id FROM webhook_deliveries WHERE status='retry'")).rows[0],'first delivery failed');
  const rule={name:'Защита закрытого реестра',blocks:['apps'],projectIds:[f.main.id],exceptProjectIds:[],classifications:[]};
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1',[JSON.stringify([rule])]);
  await f.db.pool.query('UPDATE webhook_deliveries SET available_at=now() WHERE id=$1',[retry.id]);
  const state=await until(async()=>(await f.db.pool.query<{status:string}>(
    "SELECT status FROM webhook_deliveries WHERE id=$1 AND status IN ('skipped','cancelled')",[retry.id])).rows[0],'rechecked delivery');
  assert.equal(state.status,'skipped');
  assert.equal(events.length,1);
  assert.equal((await f.db.pool.query('SELECT state FROM webhook_subscriptions')).rows[0].state,'active');
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1',[JSON.stringify([{...rule,exceptProjectIds:[f.main.id]}])]);
  await response(await f.request(f.member,f.list,'POST',{title:'Новый акт с разрешённой доставкой'}),201);
  await until(()=>events.length===2||undefined,'new event after policy exception');
  assert.equal(new Set(events).size,2);
});
