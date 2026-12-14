import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {ApiError} from '../src/core';
import {issueFixture,response} from './issues-fixture';
import {hashPassword} from '../src/modules/sessions';
import {Federation} from '../src/modules/sso/federation';

async function fixture(t:TestContext) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=(id=$1)',[f.admin.id]);
  const federation = f.app.get(Federation);
  const provider = async (issuer:string,config={}) => {
    const {rows:[row]} = await f.db.pool.query<{id:string}>(`
      INSERT INTO sso_providers(name,protocol,config,enabled,jit) VALUES($1,'oidc',$2,true,true) RETURNING id`,
    [issuer,{issuer,clientId:'fixture',...config}]);
    return federation.provider(row!.id,'oidc');
  };
  return {...f,federation,provider};
}

const codeIs = (code:string) => (error:unknown) => error instanceof ApiError &&
  (error.getResponse() as {error:{code:string}}).error.code===code;

const claims = (email:string,groups:string[] = []) => ({subject:email,email,name:'Подтверждённый владелец',groups});

test('JIT honors registration and approved domains and requires a social organization filter',async t=>{
  const f = await fixture(t);
  const slack = await f.provider('https://slack.com',{slackTeamIds:['TTASKCUP']});
  const google = await f.provider('https://accounts.google.com');
  const slackLogin = (teamId:string,email:string) => f.federation.login(slack,{...claims(email),teamId},{});
  await f.db.pool.query("UPDATE sso_policy SET signup='closed',restrict_invites=true");
  await assert.rejects(slackLogin('TTASKCUP','stranger@anywhere.test'),codeIs('SSO_SIGNUP_CLOSED'));
  await assert.rejects(f.federation.login(google,claims('unrouted-member@example.test'),{}));
  await f.db.pool.query("UPDATE sso_policy SET signup='public'");
  await assert.rejects(slackLogin('TTASKCUP','stranger@anywhere.test'),codeIs('SSO_INVITE_DOMAIN'));
  await f.db.pool.query("INSERT INTO sso_domains(name,challenge,approved) VALUES('anywhere.test','fixture',true)");
  await assert.rejects(slackLogin('TOTHER','stranger@anywhere.test'));
  assert.ok((await slackLogin('TTASKCUP','stranger@anywhere.test')).session);
  await assert.rejects(f.federation.login(google,claims('unrouted-member@example.test'),{}));
  await f.db.pool.query("UPDATE sso_policy SET signup='approved',restrict_invites=false");
  const workspace = await f.provider('https://accounts.google.com',{googleHostedDomains:['workspace.test']});
  const googleClaims = {...claims('elena@workspace.test'),hostedDomain:'workspace.test'};
  await assert.rejects(f.federation.login(workspace,googleClaims,{}),codeIs('SSO_SIGNUP_CLOSED'));
  await f.db.pool.query("INSERT INTO sso_domains(name,challenge,approved) VALUES('workspace.test','fixture',true)");
  await assert.rejects(f.federation.login(workspace,{...googleClaims,hostedDomain:'external.test'},{}));
  assert.ok((await f.federation.login(workspace,googleClaims,{})).session);

  const apple = await f.provider('https://appleid.apple.com');
  await assert.rejects(f.federation.login(apple,claims('apple@workspace.test'),{}));
  await f.db.pool.query("UPDATE sso_policy SET signup='closed',restrict_invites=true");
  await f.db.pool.query(`INSERT INTO sso_domains(name,challenge,provider_id,verified_at,claimed)
    VALUES('company.test','fixture',$1,now(),true)`,[apple.id]);
  assert.ok((await f.federation.login(apple,claims('apple@company.test'),{})).session);
});

test('Slack team binding applies within an enterprise and invalidates sessions when the filter changes',async t=>{
  const f = await fixture(t);
  const config = {slackTeamIds:['TTASKCUP'],slackEnterpriseIds:['ETASKCUP']};
  const slack = await f.provider('https://slack.com',config);
  await f.db.pool.query("UPDATE sso_policy SET signup='public'");
  const identity = {...claims('workspace-user@example.test'),teamId:'TTASKCUP',enterpriseId:'ETASKCUP'};
  const {session} = await f.federation.login(slack,identity,{});
  assert.ok(session);
  await assert.rejects(f.federation.login(slack,{...identity,teamId:'TOTHER'},{}));
  await assert.rejects(f.federation.login(slack,{...identity,enterpriseId:'EOTHER'},{}));
  const profile = () => fetch(f.base+'/profile',{headers:{cookie:'taskcup_session='+session.secret}});
  assert.equal((await profile()).status,200);
  const route = '/admin/sso/providers/'+slack.id;
  const changes = {name:slack.name,protocol:'oidc',enabled:true,jit:true,config:{...slack.config,slackTeamIds:['TOTHER']}};
  await response(await f.request(f.admin,route,'PUT',changes),200);
  assert.equal((await profile()).status,401);
  const updated = await f.federation.provider(slack.id,'oidc');
  await assert.rejects(f.federation.login(updated,identity,{}));
  assert.ok((await f.federation.login(updated,{...identity,teamId:'TOTHER'},{})).session);
});

test('required SSO accepts only selected providers and can block personal tokens',async t=>{
  const f = await fixture(t);
  const corp = await f.provider('https://id.corp.test');
  const slack = await f.provider('https://slack.com');
  const pat = await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{name:'Sync',scopes:['read']}),201);
  const {rows:[account]} = await f.db.pool.query<{email:string}>('SELECT email FROM users WHERE id=$1',[f.member.id]);
  await f.db.pool.query('UPDATE users SET password_hash=$2 WHERE id=$1',[f.member.id,await hashPassword('Локальная парольная фраза')]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) VALUES($1,$2) ON CONFLICT DO NOTHING',[f.member.id,account!.email]);
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Обязательный вход') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members VALUES($1,$2)',[group!.id,f.member.id]);
  await f.db.pool.query('INSERT INTO sso_required_groups VALUES($1)',[group!.id]);
  assert.equal((await f.request(f.member,'/profile')).status,401);
  await t.test('required group rejects an unselected provider',async()=>{
    await assert.rejects(f.federation.login(slack,claims(account!.email),{}));
  });
  await f.db.pool.query("INSERT INTO sso_identities(provider_id,subject,user_id) VALUES($1,$2,$3)",[corp.id,account!.email,f.member.id]);
  const policy = {signup:'closed',restrictInvites:false,requireSsoGroupIds:[group!.id],allowedProviderIds:[corp.id]};
  await response(await f.request(f.viewer,'/admin/sso/policy','PUT',policy),403);
  await response(await f.request(f.admin,'/admin/sso/policy','PUT',{...policy,allowedProviderIds:[randomUUID()]}),400);
  await t.test('personal tokens are blocked only when the policy opts in',async()=>{
    const bearer = () => fetch(f.base+'/profile',{headers:{authorization:'Bearer '+pat.secret}});
    assert.equal((await bearer()).status,200);
    await response(await f.request(f.admin,'/admin/sso/policy','PUT',{...policy,blockPersonalTokens:true}),200);
    assert.equal((await bearer()).status,401);
  });
  await response(await f.request(f.admin,'/admin/sso/policy','PUT',{...policy,blockPersonalTokens:false}),200);
  const current = await f.federation.login(corp,claims(account!.email),{});
  assert.ok(current.session);
  const bearer = () => fetch(f.base+'/profile',{headers:{authorization:'Bearer '+pat.secret}});
  assert.equal((await bearer()).status,200);
  assert.equal((await f.request(f.member,'/admin/sso/policy','PUT',policy)).status,401);
  const session = () => fetch(f.base+'/profile',{headers:{cookie:'taskcup_session='+current.session.secret}});
  assert.equal((await session()).status,200);
  await response(await f.request(f.admin,'/admin/sso/policy','PUT',{...policy,blockPersonalTokens:true}),200);
  const member = {id:f.member.id,cookie:'taskcup_session='+current.session.secret};
  await response(await f.request(member,'/profile/tokens','POST',{name:'New token',scopes:['read']}),403);
  const service = await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Импорт задач'}),201);
  const servicePat = await response<{secret:string}>(await f.request(f.admin,'/service-accounts/'+service.id+'/tokens','POST',
    {name:'Sync',scopes:['read']}),201);
  assert.equal((await fetch(f.base+'/profile',{headers:{authorization:'Bearer '+servicePat.secret}})).status,200);
  await response(await f.request(f.admin,'/admin/sso/policy','PUT',{...policy,allowedProviderIds:[slack.id]}),200);
  assert.equal((await session()).status,401);
  await assert.rejects(f.federation.login(corp,claims(account!.email),{}),codeIs('SSO_REQUIRED'));
});

test('group sync conflict preserves access and lets the project manager sign in',async t=>{
  const f = await fixture(t);
  const corp = await f.provider('https://id.corp.test');
  await f.db.pool.query("UPDATE sso_policy SET signup='public'");
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Руководители') RETURNING id");
  await f.db.pool.query('INSERT INTO sso_group_maps(provider_id,attribute,group_id) VALUES($1,$2,$3)',[corp.id,'leads',group!.id]);
  const project = await f.project('GRP',f.outsider);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1',[project.id]);
  await f.db.pool.query('UPDATE users SET sysadmin=false');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'group:'||$1) WHERE action='permissions.manage'",[group!.id]);
  const email = 'lead@corp-unverified.test';
  assert.ok((await f.federation.login(corp,claims(email,['leads']),{})).session);
  assert.ok((await f.federation.login(corp,claims(email),{})).session);
  assert.ok((await f.federation.login(corp,claims(email),{})).session);
  assert.equal((await f.db.pool.query('SELECT 1 FROM permission_group_members WHERE group_id=$1',[group!.id])).rowCount,1);
  assert.equal((await f.db.pool.query("SELECT 1 FROM audit_entries WHERE route='sso/group-sync/conflict'")).rowCount,1);
  assert.equal((await f.db.pool.query("SELECT 1 FROM notifications WHERE system_notice='sso.group-sync.conflict'")).rowCount,1);
});

test('the user directory excludes pending registrations; verified social sign-in and invitations replace the pending name',async t=>{
  const f = await fixture(t);
  const slack = await f.provider('https://slack.com',{slackTeamIds:['TTASKCUP']});
  await f.db.pool.query("UPDATE sso_policy SET signup='public'");
  const stage = async (email:string) => {
    const {rows:[user]} = await f.db.pool.query<{id:string}>("INSERT INTO users(email,name) VALUES($1,'Навязанное имя') RETURNING id",[email]);
    await f.db.pool.query('INSERT INTO sso_signup_pending VALUES($1)',[user!.id]);
    return user!.id;
  };
  const email = 'pending@example.test';
  const id = await stage(email);
  const list = await response<{items:{id:string}[]}>(await f.request(f.admin,'/users?q='+email),200);
  assert.ok(!list.items.some(user=>user.id===id));
  await response(await f.request(f.admin,'/users/'+id,'PATCH',{active:false}),404);
  const signIn = await f.federation.login(slack,{...claims(email),teamId:'TTASKCUP'},{});
  assert.ok(signIn.session);
  assert.equal((await f.db.pool.query('SELECT name FROM users WHERE id=$1',[id])).rows[0].name,claims(email).name);
  assert.equal((await f.db.pool.query('SELECT 1 FROM sso_signup_pending WHERE user_id=$1',[id])).rowCount,0);

  const invitedEmail = 'pending-invite@example.test';
  const invitedId = await stage(invitedEmail);
  await response(await f.request(f.admin,'/invites','POST',{name:'Новое имя',email:invitedEmail}),201);
  assert.equal((await f.db.pool.query('SELECT name FROM users WHERE id=$1',[invitedId])).rows[0].name,'Новое имя');
  assert.equal((await f.db.pool.query('SELECT 1 FROM sso_signup_pending WHERE user_id=$1',[invitedId])).rowCount,0);
});
