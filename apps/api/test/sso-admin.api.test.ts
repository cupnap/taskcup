import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture,response} from './issues-fixture';
import {createTestServer, webSetupPayload} from './harness';

test('SSO discovery starts closed and administrator can configure multiple providers without revealing secrets', async t => {
  const f = await createTestServer();
  t.after(f.close);
  const account = {name:'Мария Ланская',email:'admin@example.test',password:'длинная парольная фраза'};
  const request = (path:string, method='GET', body?:unknown, cookie='') => fetch(f.base+path,{method,
    headers:{origin:'http://taskcup.test','content-type':'application/json','x-taskcup-request':'1',cookie},
    body:body === undefined ? undefined : JSON.stringify(body)});
  const discovery = await request('/sso/discovery');
  assert.equal(discovery.status,200);
  assert.deepEqual(await discovery.json(),{providers:[],signup:'closed'});
  assert.equal((await request('/admin/sso/providers')).status,401);
  await request('/auth/setup','POST',webSetupPayload(account));
  const login = await request('/auth/login','POST',{email:account.email,password:account.password});
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  for (const label of ['Разработка','Поддержка']) {
    const created = await request('/admin/sso/providers','POST',{name:label,protocol:'oidc',enabled:true,jit:true,
      config:{issuer:'https://id.example.test',clientId:'taskcup'},secret:'очень длинный секрет'},cookie);
    assert.equal(created.status,201,await created.clone().text());
    assert.equal((await created.json()).secretConfigured,true);
  }
  const list = await request('/admin/sso/providers','GET',undefined,cookie);
  assert.equal(list.status,200);
  const page = await list.json();
  assert.equal(page.items.length,2);
  assert.ok(!JSON.stringify(page).includes('очень длинный секрет'));
  assert.equal((await request('/admin/sso/providers','POST',{name:42},cookie)).status,400);
});

test('system tokens manage SSO providers and record an audit entry; read tokens and malformed configurations are rejected',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const token = async (scope:string) => (await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',
    {name:'Инфраструктура',scopes:[scope]}),201)).secret;
  const req = (bearer:string,path:string,method='GET',body?:unknown) => fetch(f.base+path,{method,
    headers:{authorization:'Bearer '+bearer,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  const privileged = await token('system:admin');
  const read = await token('read');
  const path = '/admin/sso/providers';
  const input = {name:'Организация',protocol:'oidc',config:{issuer:'https://issuer.example.test',clientId:'client'},jit:true,enabled:true,
    secret:'private-client-secret-value'};
  await response(await req(read,path),403);
  await response(await req(read,path,'POST',input),403);
  const {id} = await response<{id:string}>(await req(privileged,path,'POST',input),201);
  await response(await req(privileged,path),200);
  for (const issuer of ['%%%','https://id.example/\u0000','https://credential@id.example']) {
    await response(await req(privileged,path,'POST',{...input,config:{...input.config,issuer}}),400);
  }
  const audit = await f.db.pool.query("SELECT * FROM audit_entries WHERE object_id=$1 AND action='sso.manage'",[id]);
  assert.equal(audit.rows[0].via,'token');
  assert.ok(!JSON.stringify(audit.rows).includes(input.secret));
});

test('signup challenge issuance resumes after the address budget expires without a password sign-in',async t=>{
  const f = await createTestServer();
  t.after(f.close);
  await f.db.pool.query("UPDATE sso_policy SET signup='public'");
  const captcha = () => fetch(f.base+'/sso/signup/captcha',{method:'POST',headers:{'content-type':'application/json',
    origin:'http://taskcup.test','x-taskcup-request':'1'},body:JSON.stringify({email:'user@taskcup.test'})});
  assert.equal((await captcha()).status,201);
  await f.db.pool.query("UPDATE login_limits SET attempts=30 WHERE bucket LIKE 'captcha:%'");
  assert.equal((await captcha()).status,429);
  await f.db.pool.query("UPDATE login_limits SET expires_at=now()-interval '1 second' WHERE bucket LIKE 'captcha:%'");
  assert.equal((await captcha()).status,201);
});
