import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {randomUUID} from 'node:crypto';
import type {AccessPolicySettings} from '@taskcup/shared';
import {hashPassword} from '../src/modules/sessions';
import {Federation} from '../src/modules/sso/federation';
import {issueFixture,response} from './issues-fixture';
import {otp} from './fixtures/otp';

type AuthRule=AccessPolicySettings['authenticationRules'][number];
const defaults={name:'Усиленная проверка входа',requireMfa:false,requireSso:false,blockTokens:false,
  sessionHours:null,passwordMinLength:null};
async function fixture(t:TestContext) {
  const f=await issueFixture(t);
  const password='Случайный длинный пароль для теста';
  await f.db.pool.query('UPDATE users SET sysadmin=(id=$1),password_hash=$2 WHERE id IN ($1,$3,$4)',
    [f.admin.id,await hashPassword(password),f.member.id,f.viewer.id]);
  const {rows:[group]}=await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Подрядчики') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members VALUES($1,$2)',[group!.id,f.member.id]);
  await f.db.pool.query("UPDATE users SET email='ira@partner.example' WHERE id=$1",[f.member.id]);
  await f.db.pool.query("INSERT INTO sso_domains(name,verified_at,challenge,claimed) VALUES('example.test',now(),'local',true)");
  const update=async (...authenticationRules:AuthRule[])=>{
    const settings=await response<AccessPolicySettings>(await f.request(f.admin,'/admin/policies'),200);
    return f.request(f.admin,'/admin/policies','PUT',{...settings,authenticationRules});
  };
  const groupRule={...defaults,groupId:group!.id,external:false};
  const externalRule={...defaults,groupId:null,external:true};
  const login=()=>f.request(f.member,'/auth/login','POST',{email:'ira@partner.example',password,remember:true});
  return {...f,groupRule,externalRule,update,password,login};
}

test('personal token policy checks current group and verified domain at creation and use',async t=>{
  const f=await fixture(t);
  const issue=(user=f.member)=>f.request(user,'/profile/tokens','POST',{name:'Планирование смен',scopes:['read']});
  const {secret}=await response<{secret:string}>(await issue(),201);
  const use=()=>fetch(f.base+'/projects',{headers:{authorization:'Bearer '+secret}});
  await response(await f.update({...f.groupRule,blockTokens:true}),200);
  await response(await use(),401);
  await response(await issue(),403);
  await response(await issue(f.viewer),201);
  await f.db.pool.query('DELETE FROM permission_group_members WHERE user_id=$1',[f.member.id]);
  await response(await use(),200);
  await response(await f.update({...f.externalRule,blockTokens:true}),200);
  await response(await issue(),403);
  await f.db.pool.query("INSERT INTO sso_domains(name,challenge) VALUES('partner.example','pending')");
  await response(await use(),401);
  await f.db.pool.query("UPDATE sso_domains SET verified_at=now() WHERE name='partner.example'");
  await response(await issue(),201);
  await response(await use(),200);
});

test('overlapping authentication policies apply the longest password and shortest session lifetime',async t=>{
  const f=await fixture(t);
  await response(await f.update({...f.externalRule,sessionHours:2,passwordMinLength:48},
    {...f.groupRule,sessionHours:1,passwordMinLength:20}),200);
  const change=(password:string)=>f.request(f.member,'/profile/password','POST',{currentPassword:f.password,password});
  await response(await change('Предпочитаемый пароль короче лимита'),400);
  await response(await f.login(),200);
  const sessions=await response<{items:{expiresAt:string;createdAt:string}[]}>(await f.request(f.member,'/profile/sessions'),200);
  for (const s of sessions.items) assert.ok(Date.parse(s.expiresAt)-Date.parse(s.createdAt)<=3_600_001);
  await f.db.pool.query("UPDATE sessions SET created_at=created_at-interval '90 minutes',expires_at=expires_at-interval '90 minutes' WHERE user_id IN ($1,$2)",[f.member.id,f.viewer.id]);
  await response(await f.request(f.member,'/profile'),401);
  await response(await f.request(f.viewer,'/profile'),200);
  await response(await f.update(),200);
  await response(await f.request(f.member,'/profile'),401);
  const renewed=await f.login();
  assert.equal(renewed.status,200);
  const cookie=renewed.headers.get('set-cookie')!.split(';')[0]!;
  const accepted=await f.request({...f.member,cookie},'/profile/password','POST',
    {currentPassword:f.password,password:'Достаточно длинная новая фраза для работы с проектами'});
  assert.equal(accepted.status,204);
});

test('external MFA policy closes prior sessions and completes enrollment at local login',async t=>{
  const f=await fixture(t);
  await response(await f.update({...f.externalRule,requireMfa:true}),200);
  await response(await f.request(f.member,'/profile'),401);
  await response(await f.request(f.viewer,'/profile'),200);
  const step=await response<{step:string;ticket:string;secret:string}>(await f.login(),200);
  assert.equal(step.step,'totp-enroll');
  const result=await f.request(f.member,'/auth/mfa/complete','POST',{ticket:step.ticket,code:otp(step.secret)});
  assert.equal(result.status,200,await result.clone().text());
  await response(await f.request({...f.member,cookie:result.headers.get('set-cookie')!.split(';')[0]!},'/profile'),200);
  await response(await f.update(),200);
  await response(await f.request(f.member,'/profile'),401);
});

test('SSO rules require a working provider, preserve administrator access and admit federated sessions',async t=>{
  const f=await fixture(t);
  const rule={...f.groupRule,requireSso:true};
  await response(await f.update({...rule,groupId:randomUUID()}),404);
  await response(await f.update(rule),400);
  const {id}=await response<{id:string}>(await f.request(f.admin,'/admin/sso/providers','POST',
    {protocol:'oidc',config:{issuer:'https://idp.example.test',clientId:'taskcup'},name:'Служба входа',enabled:true,jit:false}),201);
  await response(await f.request(f.admin,'/admin/sso/policy','PUT',
    {signup:'closed',restrictInvites:false,requireSsoGroupIds:[],allowedProviderIds:[id]}),200);
  await f.db.pool.query('INSERT INTO permission_group_members VALUES($1,$2)',[rule.groupId,f.admin.id]);
  await response(await f.update(rule),409);
  await f.db.pool.query('DELETE FROM permission_group_members WHERE user_id=$1',[f.admin.id]);
  await response(await f.update(rule),200);
  await response(await f.login(),403);
  await response(await f.request(f.member,'/profile'),401);
  await response(await f.request(f.admin,'/admin/sso/policy','PUT',
    {signup:'closed',restrictInvites:false,requireSsoGroupIds:[],allowedProviderIds:[]}),400);
  await f.db.pool.query('INSERT INTO sso_identities(provider_id,subject,user_id) VALUES($1,$2,$3)',[id,'member',f.member.id]);
  const federation=f.app.get(Federation);
  const {session}=await federation.login(await federation.provider(id,'oidc'),
    {subject:'member',email:'ira@partner.example',name:'Ира',groups:[]},{});
  assert.ok(session);
  await response(await f.request({...f.member,cookie:'taskcup_session='+session.secret},'/profile'),200);
});

test('sessions invalidated by new group membership or lost domain verification stay closed when scope changes again',async t=>{
  const f=await fixture(t);
  await response(await f.update({...f.groupRule,requireMfa:true},{...f.externalRule,sessionHours:1}),200);
  await response(await f.request(f.viewer,'/profile'),200);
  await f.db.pool.query('INSERT INTO permission_group_members VALUES($1,$2)',[f.groupRule.groupId,f.viewer.id]);
  await response(await f.request(f.viewer,'/profile'),401);
  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2',[f.groupRule.groupId,f.viewer.id]);
  await response(await f.request(f.viewer,'/profile'),401);
  await f.db.pool.query("UPDATE sessions SET created_at=now()-interval '2 hours' WHERE user_id=$1",[f.outsider.id]);
  await response(await f.request(f.outsider,'/profile'),200);
  await f.db.pool.query("DELETE FROM sso_domains WHERE name='example.test'");
  await response(await f.request(f.outsider,'/profile'),401);
  await f.db.pool.query("INSERT INTO sso_domains(name,challenge,verified_at) VALUES('example.test','reverified',now())");
  await response(await f.request(f.outsider,'/profile'),401);
});
