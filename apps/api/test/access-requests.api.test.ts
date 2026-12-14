import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Issue, Notification, Page } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';
import { eventually } from './fixtures/mail-test';
import { submitSiteAccessRequest } from './fixtures/login-proof';

const anonymous = {id: '', cookie: ''};
const received = {status:'received'};
const submit = '/access-requests/resource';
type Request = {id:string; kind:string; projectId:string|null; issueId:string|null; userId:string|null};

test('project access requests accept blind references and review is scoped, atomic and idempotent', async t => {
  const f = await issueFixture(t);
  const projectPath = '/projects/' + f.main.id;
  const review = projectPath + '/access-requests';
  await rejected(await f.request(f.outsider,projectPath), 404, 'NOT_FOUND');
  for (const reference of [f.main.key, f.main.id, randomUUID()]) {
    assert.deepEqual(await response(await f.request(f.outsider,submit,'POST',{target:'project',reference}),202),received);
  }
  await rejected(await f.request(f.outsider,submit,'POST',{target:'project',reference:'!не проект'}),400,'INVALID_INPUT');
  await rejected(await f.request(f.outsider,review),404,'NOT_FOUND');
  await rejected(await f.request(f.viewer,review),403,'FORBIDDEN');
  const rows = await response<Page<Request>>(await f.request(f.admin,review),200);
  assert.equal(rows.items.length,1);
  assert.equal(rows.items[0]?.userId,f.outsider.id);
  const notices = async (actor: typeof f.admin) =>
    (await response<Page<Notification>>(await f.request(actor,'/notifications'),200)).items;
  const adminNotice = await eventually(async () =>
    (await notices(f.admin)).find(row=>row.accessRequest?.kind==='review'), 'No access review notice arrived');
  assert.deepEqual(adminNotice.accessRequest,{kind:'review',projectId:f.main.id});
  const path = review + '/' + rows.items[0]?.id + '/decision';
  const approve = () => f.request(f.admin,path,'POST',{decision:'approved'});
  const decisions = await Promise.all([approve(),approve()]);
  assert.deepEqual(decisions.map(result=>result.status),[200,200]);
  await response(await f.request(f.outsider,projectPath),200);
  const outcome = await eventually(async () =>
    (await notices(f.outsider)).find(row=>row.accessRequest?.kind==='approved'), 'Requester did not receive approval notice');
  assert.deepEqual(outcome.accessRequest,{kind:'approved',projectId:f.main.id});
  assert.equal((await notices(f.outsider)).filter(row=>row.accessRequest?.kind==='approved').length,1);
  assert.equal((await notices(f.viewer)).filter(row=>row.accessRequest).length,0);
  await rejected(await f.request(f.admin,path,'POST',{decision:'declined'}),409,'CONFLICT');
  await rejected(await f.request(f.admin,review+'/'+randomUUID()+'/decision','POST',{decision:'approved'}),404,'NOT_FOUND');
  await response(await f.request(f.admin,projectPath+'/members/'+f.outsider.id,'DELETE'),204);
  assert.equal((await notices(f.outsider)).find(row=>row.id===outcome.id)?.accessRequest,undefined);
});

test('system invitation policy and anonymous access requests do not disclose other users', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const input = {name:'Координатор Доступа',email:randomUUID()+'@taskcup.test'};
  await rejected(await f.request(f.member,'/invites/request','POST',input),403,'FORBIDDEN');
  await f.db.pool.query("UPDATE directory_policy SET invitation_mode='approval',allow_site_access_requests=true");
  assert.deepEqual(await response(await f.request(f.member,'/invites/request','POST',input),202),received);
  const external = {...input, email:randomUUID()+'@taskcup.test'};
  for (const value of [external,external]) {
    assert.deepEqual(await response(await submitSiteAccessRequest(f.request.bind(null,anonymous),value),202),received);
  }
  await rejected(await f.request(anonymous,'/access-requests','POST',{...input,email:'нет адреса'}),400,'INVALID_INPUT');
  await rejected(await f.request(f.member,'/access-requests'),403,'FORBIDDEN');
  const page = await response<Page<Request>>(await f.request(f.admin,'/access-requests'),200);
  assert.deepEqual(page.items.map(row=>row.kind).sort(),['invitation','site']);
});

test('site review restores product access for active accounts through a default group without creating invitations', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const {rows:[person]} = await f.db.pool.query<{name:string;email:string}>(
    "UPDATE users SET password_hash='fixture only' WHERE id=$1 RETURNING name,email",[f.outsider.id]);
  await f.db.pool.query('UPDATE directory_policy SET product_access_required=true,allow_site_access_requests=true');
  await rejected(await f.request(f.outsider,'/profile'),401,'UNAUTHENTICATED');
  await response(await submitSiteAccessRequest(f.request.bind(null,anonymous),person!),202);
  const list = await response<Page<Request>>(await f.request(f.admin,'/access-requests'),200);
  const path = '/access-requests/'+list.items[0]?.id+'/decision';
  await rejected(await f.request(f.admin,path,'POST',{decision:'approved'}),409,'CONFLICT');
  await f.db.pool.query(`INSERT INTO permission_groups(name,directory_default_access,directory_product_access)
    VALUES('Доступ к Taskcup',true,true)`);
  await response(await f.request(f.admin,path,'POST',{decision:'approved'}),200);
  await response(await f.request(f.outsider,'/profile'),200);
  const notices = await eventually(async () => {
    const page = await response<Page<Notification>>(await f.request(f.outsider,'/notifications'),200);
    return page.items.find(item=>item.accessRequest?.kind==='approved');
  },'No product approval notice arrived');
  assert.deepEqual(notices.accessRequest,{kind:'approved'});
  assert.equal((await f.db.pool.query('SELECT FROM account_links WHERE user_id=$1',[f.outsider.id])).rowCount,0);
});

test('an issue without visibility is neither exposed in a review nor granted by widening its security level', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Внутреннее расследование'}),201);
  const {rows:[level]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Внутренняя проверка',ARRAY['user:'||$2::uuid::text]) RETURNING id",
    [f.main.id,f.admin.id],
  );
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[issue.id,level!.id]);
  const issuePath = '/issues/' + issue.key;
  await rejected(await f.request(f.outsider,issuePath+'/mention-access','POST',{userIds:[f.member.id]}),404,'NOT_FOUND');
  await rejected(await f.request(f.outsider,submit,'POST',{target:'issue',reference:'SHIP-2147483648'}),400,'INVALID_INPUT');
  assert.deepEqual(await response(await f.request(f.outsider,submit,'POST',{target:'issue',reference:issue.key}),202),received);
  let page = await response<Page<Request>>(await f.request(f.admin,'/projects/'+f.main.id+'/access-requests'),200);
  assert.equal(page.items.length,1);
  const decide = '/projects/'+f.main.id+'/access-requests/'+page.items[0]?.id+'/decision';
  await rejected(await f.request(f.admin,decide,'POST',{decision:'approved'}),409,'CONFLICT');
  await rejected(await f.request(f.outsider,issuePath),404,'NOT_FOUND');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'role:member') WHERE action='project.members.manage'");
  page = await response<Page<Request>>(await f.request(f.member,'/projects/'+f.main.id+'/access-requests'),200);
  assert.deepEqual(page.items,[]);
  await rejected(await f.request(f.member,decide,'POST',{decision:'declined'}),404,'NOT_FOUND');
  await response(await f.request(f.admin,decide,'POST',{decision:'declined'}),200);
});

test('mention requests are restricted by issue edit rights and directory browse permission', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Проверить передачу смены'}),201);
  const path = '/issues/' + issue.key + '/mention-access';
  const candidates = path+'/candidates?q='+encodeURIComponent('Оператор Гобеленов');
  await rejected(await f.request(f.viewer,candidates),403,'FORBIDDEN');
  const people = await response<Page<{id:string;name:string}>>(await f.request(f.member,candidates),200);
  assert.deepEqual(people.items,[{id:f.outsider.id,name:'Оператор Гобеленов'}]);
  await f.db.pool.query("UPDATE directory_global_grants SET all_users=false WHERE action='permission-directory.people.browse'");
  await rejected(await f.request(f.member,candidates),403,'FORBIDDEN');
  await rejected(await f.request(f.member,path,'POST',{userIds:[f.outsider.id]}),403,'FORBIDDEN');
  await f.db.pool.query("UPDATE directory_global_grants SET all_users=true WHERE action='permission-directory.people.browse'");
  await rejected(await f.request(f.member,path,'POST',{userIds:['не uuid']}),400,'INVALID_INPUT');
  for (let retry=0;retry<2;retry++)
    assert.deepEqual(await response(await f.request(f.member,path,'POST',{userIds:[f.outsider.id,f.viewer.id]}),202),received);
  const review = '/projects/'+f.main.id+'/access-requests';
  const pending = await response<Page<Request>>(await f.request(f.admin,review+'?status=pending'),200);
  assert.equal(pending.items.length,1);
  assert.equal(pending.items[0]?.kind,'mention');
  assert.equal(pending.items[0]?.userId,f.outsider.id);
  await response(await f.request(f.admin,review+'/'+pending.items[0]?.id+'/decision','POST',{decision:'approved'}),200);
  await response(await f.request(f.outsider,'/issues/'+issue.key),200);
  const none = await response<Page<unknown>>(await f.request(f.member,candidates),200);
  assert.deepEqual(none.items,[]);
});
