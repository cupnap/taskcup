import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {promisify} from 'node:util';
import {otp} from './fixtures/otp';
import {until} from './fixtures/webhooks';
import {createTestServer, webSetupPayload} from './harness';
import {rejected,response} from './issues-fixture';

const administrator={email:'support-admin@example.test',name:'Инна Лебедева',password:'Пароль для доступа к панели поставок!'};
const employee={email:'warehouse@example.test',password:administrator.password};
const ipRule={capacity:1,refillPerMinute:1};
const limits='/admin/api-limits';

async function recoveryFixture(t:TestContext) {
  const previous=process.env.API_RATE_WAIT_MS;
  process.env.API_RATE_WAIT_MS='25';
  t.after(()=>{
    if (previous===undefined) delete process.env.API_RATE_WAIT_MS;
    else process.env.API_RATE_WAIT_MS=previous;
  });
  const server=await createTestServer();
  t.after(server.close);
  const request=(path:string,method='GET',body?:unknown,cookie?:string,forwarded?:string)=>fetch(server.base+path,{
    method,headers:{origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json',
      ...(cookie && {cookie}),...(forwarded && {'x-forwarded-for':forwarded})},
    body:body===undefined ? undefined : JSON.stringify(body),
  });
  const {id}=await response<{id:string}>(await request('/auth/setup','POST',webSetupPayload(administrator)),201);
  await server.db.pool.query(`INSERT INTO users(email,name,password_hash)
    SELECT $2,'Дмитрий Голубев',password_hash FROM users WHERE id=$1`,[id,employee.email]);
  const login=()=>request('/auth/login','POST',{email:administrator.email,password:administrator.password});
  const cookie=sessionCookie(await login());
  const save=async (settings:object,session=cookie)=>{
    const {version}=await response<{version:number}>(await request(limits,'GET',undefined,session),200);
    return response<{version:number;ip:typeof ipRule|null}>(await request(limits,'PUT',{version,...settings},session),200);
  };
  const exhaust=async ()=>{
    await response(await request('/status'),200);
    const throttled=await request('/status');
    assert.equal(throttled.headers.get('RateLimit-Reason'),'taskcup-ip-based');
    await rejected(throttled,429,'RATE_LIMITED');
  };
  return {...server,request,login,cookie,id,save,exhaust};
}

function sessionCookie(result:Response) {
  assert.equal(result.status,200);
  const cookie=result.headers.get('set-cookie')?.split(';')[0];
  assert.match(cookie ?? '',/^taskcup_session=[a-f0-9]{64}$/);
  return cookie!;
}

test('a sysadmin can load sign-in settings, authenticate and remove an exhausted IP rule',async t=>{
  const f=await recoveryFixture(t);
  await f.save({ip:ipRule});
  await f.exhaust();
  const setup=await f.request('/auth/setup');
  const sessionPolicy=await f.request('/auth/session-policy');
  assert.deepEqual([setup.status,sessionPolicy.status],[200,200]);
  const wrong=(email:string)=>f.request('/auth/login','POST',{email,password:'Чужой пароль'});
  for (const email of [administrator.email,employee.email,'missing@example.test']) {
    const result=await wrong(email);
    assert.equal(result.headers.get('RateLimit-Reason'),'taskcup-ip-based');
    assert.equal(result.headers.get('set-cookie'),null);
    await rejected(result,429,'RATE_LIMITED');
  }
  await rejected(await f.request('/auth/login','POST',employee),429,'RATE_LIMITED');
  const login=await f.login();
  assert.equal(login.headers.get('Retry-After'),null);
  assert.equal(login.headers.get('RateLimit-Reason'),null);
  const cookie=sessionCookie(login);
  await response(await f.request('/profile','GET',undefined,cookie),200);
  assert.equal((await f.save({ip:null},cookie)).ip,null);
  await response(await f.request('/auth/login','POST',employee),200);
});

test('an exhausted IP rule leaves SSO discovery and callbacks a separate per-network budget',async t=>{
  const f=await recoveryFixture(t);
  await f.save({ip:ipRule});
  await f.exhaust();
  const provider=randomUUID();
  const steps=[
    {name:'discovery',budget:300,status:200,send:()=>f.request('/sso/discovery?domain=example.test')},
    {name:'OIDC query callback',budget:60,status:303,send:()=>fetch(f.base+'/sso/oidc/'+provider+'/callback?state=подделка&code=1',
      {redirect:'manual'})},
    {name:'OIDC form callback',budget:0,status:303,send:()=>fetch(f.base+'/sso/oidc/'+provider+'/callback',{method:'POST',
      redirect:'manual',headers:{'content-type':'application/x-www-form-urlencoded'},body:'state=подделка&code=1'})},
    {name:'SAML callback',budget:100,status:303,send:()=>fetch(f.base+'/sso/saml/'+provider+'/callback',{method:'POST',
      redirect:'manual',headers:{'content-type':'application/x-www-form-urlencoded'},body:'RelayState=1&SAMLResponse=PA=='})},
  ];
  for (const {name,budget,status,send} of steps) {
    for (let attempt=1;attempt<=budget;attempt++) {
      const result=await send();
      await result.body?.cancel();
      assert.equal(result.status,status,name+' attempt '+attempt);
    }
    const limited=await send();
    assert.equal(limited.headers.get('RateLimit-Reason'),null,name);
    assert.ok(Number(limited.headers.get('Retry-After'))>0,name);
    await rejected(limited,429,'RATE_LIMITED');
  }
  await rejected(await f.request('/auth/login','POST',employee),429,'RATE_LIMITED');
  const cookie=sessionCookie(await f.login());
  assert.equal((await f.save({ip:null},cookie)).ip,null);
  await rejected(await steps[0]!.send(),429,'RATE_LIMITED');
});

test('administrator IP recovery preserves second-factor verification and one-time recovery codes',async t=>{
  const f=await recoveryFixture(t);
  const {ticket,secret}=await response<{ticket:string;secret:string}>(await f.request('/profile/mfa/totp/setup','POST',
    {password:administrator.password},f.cookie),201);
  const {codes}=await response<{codes:string[]}>(await f.request('/profile/mfa/totp/enable','POST',
    {ticket,code:otp(secret)},f.cookie),201);
  await f.save({ip:ipRule});
  await f.exhaust();
  const login=await f.login();
  assert.equal(login.headers.get('set-cookie'),null);
  const challenge=await response<{step:string;ticket:string}>(login,200);
  assert.equal(challenge.step,'totp');
  const use=(code:string)=>f.request('/auth/mfa/complete','POST',{ticket:challenge.ticket,code});
  const invalid=await use('0000-0000-0000-0000');
  assert.equal(invalid.headers.get('set-cookie'),null);
  await rejected(invalid,429,'RATE_LIMITED');
  const success=await use(codes[0]!);
  assert.equal(success.headers.get('Retry-After'),null);
  const cookie=sessionCookie(success);
  await rejected(await use(codes[0]!),429,'RATE_LIMITED');
  const {recoveryRemaining}=await response<{recoveryRemaining:number}>(await f.request('/profile/mfa','GET',undefined,cookie),200);
  assert.equal(recoveryRemaining,9);
});

test('administrator IP recovery keeps login proof mandatory and makes challenges available',async t=>{
  const f=await recoveryFixture(t);
  await f.db.pool.query('UPDATE account_security_policy SET captcha_after=1 WHERE singleton');
  await f.save({ip:ipRule});
  await f.exhaust();
  await rejected(await f.request('/auth/login','POST',{email:administrator.email,password:'Чужой пароль'}),429,'RATE_LIMITED');
  await rejected(await f.login(),400,'CAPTCHA_REQUIRED');
  const proof=await response<{challenge:string;difficulty:number}>(await f.request('/auth/captcha','POST',{email:administrator.email}),201);
  assert.ok(proof.challenge.length>32);
  assert.ok(proof.difficulty>=21);
});

test('rotating IPv6 addresses cannot reset the password proof budget during recovery',async t=>{
  const proxy=process.env.TRUSTED_PROXY_HOST;
  process.env.TRUSTED_PROXY_HOST='127.0.0.1';
  t.after(()=>{
    if (proxy===undefined) delete process.env.TRUSTED_PROXY_HOST;
    else process.env.TRUSTED_PROXY_HOST=proxy;
  });
  const f=await recoveryFixture(t);
  await f.db.pool.query('UPDATE account_security_policy SET captcha_after=2 WHERE singleton');
  await f.save({ip:ipRule});
  const login=(ip:string,password:string)=>f.request('/auth/login','POST',{email:administrator.email,password},undefined,ip);
  await rejected(await login('2001:db8:321:4::1','Чужой пароль'),401,'INVALID_CREDENTIALS');
  await rejected(await login('2001:db8:321:4::2','Чужой пароль'),429,'RATE_LIMITED');
  await rejected(await login('2001:db8:321:4::3',administrator.password),400,'CAPTCHA_REQUIRED');
});

test('operator reset clears the IP rule once, preserves other counters and invalidates the live app cache',async t=>{
  const f=await recoveryFixture(t);
  const {version}=await f.save({ip:ipRule,session:ipRule});
  await response(await f.request('/projects','GET',undefined,f.cookie),200);
  await f.exhaust();
  const reset=()=>promisify(execFile)(process.execPath,['--import','tsx',join(__dirname,'../src/modules/api-limits/reset-ip-limit.ts')]);
  await reset();
  await reset();
  const saved=await response<{ip:unknown;session:object;version:number}>(await f.request(limits,'GET',undefined,f.cookie),200);
  assert.equal(saved.ip,null);
  assert.deepEqual(saved.session,ipRule);
  assert.equal(saved.version,version+1);
  const audit=await f.db.pool.query(`SELECT actor_id,via,action,method,route FROM audit_entries WHERE route='reset-api-ip-limit'`);
  assert.deepEqual(audit.rows,[{actor_id:null,via:'system',action:'api-limits.manage',method:'CLI',route:'reset-api-ip-limit'}]);
  const event=await f.db.pool.query<{version:number}>(`SELECT (payload->>'version')::int AS version
    FROM outbox_events WHERE type='api-limits.changed' ORDER BY position DESC LIMIT 1`);
  assert.equal(event.rows[0]?.version,version+1);
  await until(async ()=>{
    const status=await f.request('/status');
    await status.body?.cancel();
    return status.ok || undefined;
  },'the application did not observe the CLI reset',2000);
  const existing=await f.request('/projects','GET',undefined,f.cookie);
  assert.equal(existing.headers.get('RateLimit-Reason'),'taskcup-session-based');
  await rejected(existing,429,'RATE_LIMITED');
});
