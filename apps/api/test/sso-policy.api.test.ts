import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {issueFixture,response} from './issues-fixture';
import {resetAdminPassword} from '../src/modules/auth';
import {hashPassword} from '../src/modules/sessions';
import {otp} from './fixtures/otp';
import {handoffCookie} from '../src/modules/sso/factor';
import {Federation} from '../src/modules/sso/federation';

test('required group blocks existing local sessions and password login; timed CLI recovery is limited to the selected administrator',async t=>{
  const f = await issueFixture(t);
  const password = 'Сложная парольная фраза Ольги!';
  await f.db.pool.query("UPDATE users SET password_hash=$2,sysadmin=(id=$1) WHERE id IN ($1,$3,$4)",
    [f.admin.id,await hashPassword(password),f.member.id,f.viewer.id]);
  const {rows:[group]} = await f.db.pool.query("INSERT INTO permission_groups(name) VALUES('Единый вход') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members VALUES($1,$2),($1,$3)',[group.id,f.admin.id,f.member.id]);
  const {rows:[admin]} = await f.db.pool.query('SELECT email FROM users WHERE id=$1',[f.admin.id]);
  const {id:providerId} = await response<{id:string}>(await f.request(f.admin,'/admin/sso/providers','POST',{
    name:'Корпоративный вход',protocol:'oidc',config:{issuer:'https://login.example.test',clientId:'taskcup'},jit:false,enabled:true,
  }),201);
  const federation = f.app.get(Federation);
  await f.db.pool.query('INSERT INTO sso_identities(provider_id,subject,user_id) VALUES($1,$2,$3)',[providerId,'owner',f.admin.id]);
  const {session} = await federation.login(await federation.provider(providerId,'oidc'),
    {subject:'owner',email:admin.email,name:'Архивариус Декораций',groups:[]},{});
  assert.ok(session);
  const owner = {...f.admin,cookie:'taskcup_session='+session.secret};
  await response(await f.request(owner,'/admin/sso/policy','PUT',
    {signup:'closed',restrictInvites:false,requireSsoGroupIds:[group.id],allowedProviderIds:[providerId]}),200);
  assert.equal((await f.request(f.member,'/profile')).status,401);
  assert.equal((await f.request(f.viewer,'/profile')).status,200);
  const login = () => f.request(f.admin,'/auth/login','POST',{email:admin.email,password});
  assert.equal((await login()).status,403);
  await resetAdminPassword(f.db,admin.email,password,false,true);
  const ok = await login();
  assert.equal(ok.status,200);
  const cookie = ok.headers.get('set-cookie')!.split(';')[0]!;
  assert.equal((await fetch(f.base+'/profile',{headers:{cookie}})).status,200);
  await f.db.pool.query("UPDATE users SET sso_recovery_until=now()-interval '1 second' WHERE id=$1",[f.admin.id]);
  assert.equal((await fetch(f.base+'/profile',{headers:{cookie}})).status,401);
  assert.equal((await login()).status,403);
});

test('domain-assigned IdP can link active managed accounts; mapping removal revokes synchronized access but preserves manual groups',async t=>{
  const f = await issueFixture(t);
  const email = 'olga@company.example';
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query('UPDATE users SET password_hash=$2,email=$3 WHERE id=$1',[f.member.id,await hashPassword(randomUUID()),email]);
  const {rows:groups} = await f.db.pool.query("INSERT INTO permission_groups(name) VALUES('Внешняя'),('Ручная') RETURNING id,name");
  const mappings = groups.map(row=>({groupId:row.id,attribute:row.name}));
  await f.db.pool.query('INSERT INTO permission_group_members VALUES($1,$2)',[groups[1].id,f.member.id]);
  const data = {name:'Организация',protocol:'oidc',config:{issuer:'https://id.example.test',clientId:'taskcup'},jit:true,enabled:true,mappings};
  const {id} = await response<{id:string}>(await f.request(f.admin,'/admin/sso/providers','POST',data),201);
  const federation = f.app.get(Federation);
  const p = await federation.provider(id,'oidc');
  const claims = {subject:'42',email,name:'Ольга',groups:['Внешняя','Ручная']};
  await assert.rejects(federation.login(p,claims,{}));
  await f.db.pool.query(`INSERT INTO sso_domains(name,challenge,verified_at,claimed,provider_id)
    VALUES('company.example','test',now(),true,$1)`,[id]);
  const [{session}] = await Promise.all([federation.login(p,claims,{}),federation.login(p,claims,{})]);
  assert.ok(session);
  const who = () => fetch(f.base+'/profile',{headers:{cookie:'taskcup_session='+session.secret}});
  assert.equal((await who()).status,200);
  await assert.rejects(federation.login(p,{...claims,email:'olga@other.example'},{}));
  await assert.rejects(federation.login(p,{...claims,subject:'43'},{}));
  await response(await f.request(f.admin,'/admin/sso/providers/'+id,'PUT',{...data,mappings:[]}),200);
  const memberships = (await f.db.pool.query('SELECT group_id FROM permission_group_members WHERE user_id=$1',[f.member.id])).rows;
  assert.deepEqual(memberships,[{group_id:groups[1].id}]);
  await response(await f.request(f.admin,'/admin/sso/providers/'+id,'PUT',{...data,enabled:false}),200);
  assert.equal((await who()).status,401);
  await response(await f.request(f.admin,'/admin/sso/providers/'+id,'PUT',data),200);
  assert.equal((await who()).status,401);
});

test('federated MFA handoff is private, single use and invalidated when the provider changes',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {rows:[group]} = await f.db.pool.query("INSERT INTO permission_groups(name) VALUES('С проверкой') RETURNING id");
  await f.db.pool.query('INSERT INTO account_security_mfa_groups VALUES($1)',[group.id]);
  await f.db.pool.query("UPDATE sso_policy SET signup='public'");
  const data = {name:'Проверка',protocol:'oidc',config:{issuer:'https://issuer.example',clientId:'test'},enabled:true,jit:true,
    mappings:[{groupId:group.id,attribute:'mfa'}]};
  const {id} = await response<{id:string}>(await f.request(f.admin,'/admin/sso/providers','POST',data),201);
  const federation = f.app.get(Federation);
  const result = await federation.login(await federation.provider(id,'oidc'),
    {name:'Мария',subject:'subject',email:'maria@issuer.example',groups:['mfa']},{});
  assert.ok(result.handoff);
  assert.equal((await f.db.pool.query('SELECT id FROM sessions WHERE sso_provider_id=$1',[id])).rowCount,0);
  const get = (cookie:string) => fetch(f.base+'/sso/factor',{headers:{cookie}});
  assert.equal((await get('')).status,404);
  const step = await response<{step:string;ticket:string;secret:string}>(await get(handoffCookie()+'='+result.handoff),200);
  assert.equal(step.step,'totp-enroll');
  assert.ok(step.secret);
  assert.equal((await get(handoffCookie()+'='+result.handoff)).status,404);
  const completed = await f.request(f.member,'/auth/mfa/complete','POST',{ticket:step.ticket,code:otp(step.secret)});
  assert.equal(completed.status,200,await completed.clone().text());
  const cookie=completed.headers.get('set-cookie')!.split(';')[0]!;
  assert.equal((await fetch(f.base+'/profile',{headers:{cookie}})).status,200);
  const again = await federation.login(await federation.provider(id,'oidc'),
    {name:'Мария',subject:'subject',email:'maria@issuer.example',groups:['mfa']},{});
  const challenge = await response<{ticket:string}>(await get(handoffCookie()+'='+again.handoff),200);
  await response(await f.request(f.admin,'/admin/sso/providers/'+id,'PUT',{...data,enabled:false}),200);
  assert.equal((await fetch(f.base+'/profile',{headers:{cookie}})).status,401);
  assert.equal((await f.request(f.member,'/auth/mfa/complete','POST',{ticket:challenge.ticket,code:'000000'})).status,404);
});

test('verified social email links only verified local accounts and a routed provider activates an invited account without retaining its invite',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const provider = async (issuer:string) => {
    const {id} = await response<{id:string}>(await f.request(f.admin,'/admin/sso/providers','POST',
      {protocol:'oidc',config:{issuer,clientId:'test'},name:'Тест',enabled:true,jit:true}),201);
    return f.app.get(Federation).provider(id,'oidc');
  };
  const fed = f.app.get(Federation);
  const google = await provider('https://accounts.google.com');
  const claims = {subject:'social-account',name:'Олеся',email:'social-member@example.test',groups:[]};
  await f.db.pool.query('UPDATE users SET email=$2,password_hash=$3 WHERE id=$1',[f.member.id,claims.email,await hashPassword(randomUUID())]);
  await assert.rejects(fed.login(google,claims,{}));
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2)',[f.member.id,claims.email]);
  assert.ok((await fed.login(google,claims,{})).session);
  const corporate = await provider('https://accounts.corporate.example');
  await f.db.pool.query("INSERT INTO sso_domains(name,provider_id,verified_at,challenge,claimed) VALUES('corp.example',$1,now(),'test',true)",[corporate.id]);
  const email = 'invited@corp.example';
  const invite = await response<{userId:string}>(await f.request(f.admin,'/invites','POST',{email,name:'Олеся'}),201);
  assert.ok((await fed.login(corporate,{...claims,email},{})).session);
  assert.equal((await f.db.pool.query('SELECT FROM account_links WHERE user_id=$1',[invite.userId])).rowCount,0);
  assert.equal((await f.db.pool.query('SELECT FROM mail_verified_addresses WHERE user_id=$1 AND email=$2',[invite.userId,email])).rowCount,1);
  await assert.rejects(fed.login(corporate,{...claims,email:'another@elsewhere.example'},{}));
});

test('required SSO policy keeps a working sign-in path for the saving administrator',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true,password_hash=$2 WHERE id=$1',[f.admin.id,await hashPassword(randomUUID())]);
  const {rows:[account]} = await f.db.pool.query<{email:string}>('SELECT email FROM users WHERE id=$1',[f.admin.id]);
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Корпоративный вход') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members VALUES($1,$2)',[group!.id,f.admin.id]);
  const providerInput = {name:'Корпоративный каталог',protocol:'oidc',config:{issuer:'https://directory.example.test',clientId:'taskcup'},jit:false};
  const addProvider = async (enabled:boolean) => (await response<{id:string}>(
    await f.request(f.admin,'/admin/sso/providers','POST',{...providerInput,enabled}),201)).id;
  const allowed = await addProvider(true);
  const disabled = await addProvider(false);
  const policy = {signup:'closed',restrictInvites:false,requireSsoGroupIds:[group!.id]};
  const save = (data:unknown,actor=f.admin)=>f.request(actor,'/admin/sso/policy','PUT',data);
  for (const [label,ids] of [['omitted',undefined],['empty',[]],['disabled',[disabled]]] as const) {
    await t.test(label+' provider selection returns 400',async()=>{
      await response(await save({...policy,allowedProviderIds:ids}),400);
    });
    // Restore the test fixture on the baseline, which accepts invalid policies.
    await f.db.pool.query('DELETE FROM sso_required_groups');
    await f.db.pool.query('DELETE FROM sso_policy_providers');
  }
  await t.test('a local administrator without a federated sign-in is protected',async()=>{
    await response(await save({...policy,allowedProviderIds:[allowed]}),409);
  });
  await f.db.pool.query('DELETE FROM sso_required_groups');
  await f.db.pool.query('INSERT INTO sso_identities(provider_id,subject,user_id) VALUES($1,$2,$3)',
    [allowed,'administrator',f.admin.id]);
  const federation = f.app.get(Federation);
  const provider = await federation.provider(allowed,'oidc');
  const identity = {subject:'administrator',email:account!.email,name:'Администратор',groups:[]};
  const {session} = await federation.login(provider,identity,{});
  assert.ok(session);
  const actor = {...f.admin,cookie:'taskcup_session='+session.secret};
  const result = await response<{allowedProviderIds:string[]}>(await save({...policy,allowedProviderIds:[allowed]},actor),200);
  assert.deepEqual(result.allowedProviderIds,[allowed]);
  assert.deepEqual((await response<{allowedProviderIds:string[]}>(await save(policy,actor),200)).allowedProviderIds,[allowed]);
  const providerRoute = '/admin/sso/providers/'+allowed;
  await response(await f.request(actor,providerRoute,'PUT',{...providerInput,enabled:false}),409);
  await response(await f.request(actor,providerRoute,'DELETE'),409);
  assert.equal((await f.request(actor,'/profile')).status,200);
  assert.equal((await f.request(f.admin,'/profile')).status,401);
  assert.ok((await federation.login(provider,identity,{})).session);
});
