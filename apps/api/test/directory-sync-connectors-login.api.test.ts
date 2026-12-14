import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {hashPassword} from '../src/modules/sessions';
import {issueFixture,rejected,response} from './issues-fixture';

const options = {name:'Рабочий каталог Crowd',enabled:true,provider:'crowd',
  config:{url:'https://directory-fixture:9443/crowd',application:'taskcup',ssoCookie:'crowd.token_key'}};
const primaryAccountKey = 'key:00000000000000000001';

async function crowdFixture(t:TestContext) {
  const oldAllowlist = process.env.OUTBOUND_ALLOWLIST;
  const oldProxy = process.env.TRUSTED_PROXY_HOST;
  process.env.OUTBOUND_ALLOWLIST = 'directory-fixture';
  process.env.TRUSTED_PROXY_HOST = '127.0.0.1';
  t.after(()=>{
    if (oldAllowlist===undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = oldAllowlist;
    if (oldProxy===undefined) delete process.env.TRUSTED_PROXY_HOST;
    else process.env.TRUSTED_PROXY_HOST = oldProxy;
  });
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {id} = await response<{id:string}>(await f.request(f.admin,'/directory-sync/sources','POST',{
    ...options,secret:'fixture-crowd-secret',
  }),201);
  const authenticate = (password:string,email='example-operator@example.test')=>fetch(f.base+'/auth/login',{
    method:'POST',headers:{origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'},
    body:JSON.stringify({email,password}),
  });
  return {...f,id,source:'/directory-sync/sources/'+id,authenticate};
}

test('a Crowd directory provisions a person, verifies password and SSO independently, and refuses the old session after disable',async t=>{
  const f = await crowdFixture(t);
  const {id,source,authenticate} = f;
  const {id:runId} = await response<{id:string}>(await f.request(f.admin,source+'/sync','POST'),202);
  let runStatus:string|undefined;
  for (let attempt=0;attempt<100;attempt++) {
    const {rows:[run]} = await f.db.pool.query<{status:string}>('SELECT status FROM directory_sync_runs WHERE id=$1',[runId]);
    runStatus = run?.status;
    if (runStatus!=='queued' && runStatus!=='running') break;
    await delay(50);
  }
  assert.equal(runStatus,'succeeded');
  const login = await authenticate('fixture-user-password');
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  const person = await response<{id:string;name:string}>(login,200);
  assert.ok(cookie);
  assert.equal(person.name,'Дежурный Примеров');
  await response(await f.request(f.admin,'/users/'+person.id+'/reset','POST'),409);
  const headers = {'x-forwarded-for':'10.0.0.4',cookie:'crowd.token_key=crowd-fixture-token'};
  const crowd = await fetch(f.base+'/directory-sync/crowd/'+id,{headers,redirect:'manual'});
  assert.equal(crowd.status,303);
  const issued = crowd.headers.get('set-cookie')?.split(';')[0];
  assert.ok(issued);
  const federated = await response<{id:string}>(await fetch(f.base+'/profile',{headers:{cookie:issued}}),200);
  assert.equal(federated.id,person.id);
  await response(await fetch(f.base+'/directory-sync/crowd/'+id,{headers:{...headers,'x-forwarded-for':'10.0.0.5'}}),403);
  await response(await f.request(f.admin,source,'PUT',{...options,enabled:false}),200);
  await response(await fetch(f.base+'/profile',{headers:{cookie:issued}}),401);
  await response(await fetch(f.base+'/profile',{headers:{cookie}}),401);
});

test('wrong directory, local and unknown credentials share the same response deadline',async t=>{
  const f = await crowdFixture(t);
  // A legacy local password on the account cannot override the directory's decision.
  const retiredLocalPassword = 'old-local-password-7884';
  await f.db.pool.query("UPDATE users SET email='example-operator@example.test',password_hash=$2 WHERE id=$1",
    [f.outsider.id,await hashPassword(retiredLocalPassword)]);
  await f.db.pool.query(`INSERT INTO directory_sync_users(source_id,user_id,external_id,profile)
    VALUES($1,$2,$3,'{"username":"example-operator"}')`,[f.id,f.outsider.id,primaryAccountKey]);
  await f.db.pool.query("UPDATE users SET email='local@example.test',password_hash=$2 WHERE id=$1",
    [f.member.id,await hashPassword('правильный локальный пароль')]);
  const latencies = await Promise.all(['example-operator@example.test','local@example.test','absent@example.test'].map(async email=>{
    const started = performance.now();
    await rejected(await f.authenticate(retiredLocalPassword,email),401,'INVALID_CREDENTIALS');
    return performance.now()-started;
  }));
  t.diagnostic('Rejected password response times (ms): '+latencies.map(Math.round).join(', '));
  assert.ok(Math.max(...latencies)-Math.min(...latencies)<500);
});

test('Crowd SSO limits client and source attempts and resumes after each window expires',async t=>{
  const f = await crowdFixture(t);
  await f.db.pool.query(`INSERT INTO directory_sync_users(source_id,user_id,external_id,profile)
    VALUES($1,$2,$3,'{"username":"example-operator"}')`,[f.id,f.outsider.id,primaryAccountKey]);
  const endpoint = f.base+'/directory-sync/crowd/'+f.id;
  const attempt = (token='crowd-fixture-token')=>fetch(endpoint,{headers:{
    'x-forwarded-for':'10.0.0.4',cookie:'crowd.token_key='+token,
  },redirect:'manual'});
  assert.equal((await attempt()).status,303);
  for (let i=1;i<20;i++) await response(await attempt('unknown-session'),403);
  async function assertThrottled() {
    const throttled = await attempt();
    assert.equal(throttled.status,429);
    await rejected(throttled,429,'RATE_LIMITED');
    assert.ok(Number(throttled.headers.get('retry-after'))>0);
    assert.equal(throttled.headers.get('set-cookie'),null);
  }
  await assertThrottled();
  await f.db.pool.query("UPDATE login_limits SET expires_at=now()-interval '1 second' WHERE starts_with(bucket,'directory-sync:crowd-ip:')");
  assert.equal((await attempt()).status,303);
  await f.db.pool.query('UPDATE login_limits SET attempts=120 WHERE bucket=$1',['directory-sync:crowd-source:'+f.id]);
  await assertThrottled();
  await f.db.pool.query("UPDATE login_limits SET expires_at=now()-interval '1 second' WHERE bucket=$1",['directory-sync:crowd-source:'+f.id]);
  assert.equal((await attempt()).status,303);
});
