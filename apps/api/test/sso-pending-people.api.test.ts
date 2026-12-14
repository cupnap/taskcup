import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue,IssuePerson,IssueVotes,Page} from '@taskcup/shared';
import {SignupRetention} from '../src/modules/sso/signup';
import {issueFixture,rejected,response} from './issues-fixture';
import {webhookPath,webhookReceiver,withWebhookEnv} from './fixtures/webhooks';

test('only eligible people appear in project, permission, notification and mention pickers', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const pending = await f.user('Координатор доставки');
  const invited = await f.user('Координатор склада');
  await f.db.pool.query('INSERT INTO sso_signup_pending(user_id) VALUES($1)',[pending.id]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member'),($1,$3,'member')",
    [f.main.id,pending.id,invited.id]);
  const root = '/projects/'+f.main.id;
  const q = '?'+new URLSearchParams({q:'Координатор'});
  for (const route of ['/projects/candidates',root+'/candidates','/permissions/directory/users',
    root+'/permissions/directory/users',root+'/notification-scheme/directory/users',root+'/issue-mentions']) {
    await t.test(route.replace(f.main.id,':projectId'),async()=>{
      const page = await response<{items:{id:string}[]}>(await f.request(f.admin,route+q),200);
      assert.deepEqual(page.items.map(item=>item.id),[invited.id]);
    });
  }
});

test('pending registrations cannot be assigned as members, leads, groups or recipients', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const pending = await f.user('Неподтверждённый участник');
  const invited = await f.user('Приглашённый участник');
  await f.db.pool.query('INSERT INTO sso_signup_pending(user_id) VALUES($1)',[pending.id]);
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Логистика') RETURNING id");
  const root = '/projects/'+f.main.id;
  const targets = [
    {route:root+'/members',method:'POST',body:(id:string)=>({userId:id,role:'member'}),success:201},
    {route:root,method:'PATCH',body:(id:string)=>({leadId:id}),success:200},
    {route:root+'/permissions/assignments',method:'POST',body:(id:string)=>({kind:'user',roleId:'member',subjectId:id}),success:201},
  ];
  for (const {route,method,body,success} of targets) {
    await t.test(route.replace(f.main.id,':projectId'),async()=>{
      await rejected(await f.request(f.admin,route,method,body(pending.id)),404,'NOT_FOUND');
      await rejected(await f.request(f.admin,route,method,body(randomUUID())),404,'NOT_FOUND');
      await rejected(await f.request(f.admin,route,method,body('invalid')),400,'INVALID_INPUT');
      await response(await f.request(f.admin,route,method,body(invited.id)),success);
    });
  }
  await t.test('group membership',async()=>{
    const route = '/permissions/directory/groups/'+group!.id+'/members/';
    await rejected(await f.request(f.admin,route+pending.id,'PUT'),404,'NOT_FOUND');
    await response(await f.request(f.admin,route+invited.id,'PUT'),204);
  });
  await t.test('notification recipients',async()=>{
    const route = root+'/notification-scheme';
    const current = await response<{projectVersion:number;scheme:{id:string;version:number}}>(await f.request(f.admin,route),200);
    const body = (id:string)=>({schemeId:current.scheme.id,version:current.scheme.version,projectVersion:current.projectVersion,
      rules:{commented:['user:'+id]}});
    await rejected(await f.request(f.admin,route,'PATCH',body(pending.id)),404,'NOT_FOUND');
    await response(await f.request(f.admin,route,'PATCH',body(invited.id)),200);
  });
});

test('signup retention removes expired registrations alongside a legacy foreign-key reference', async t => {
  const f = await issueFixture(t);
  const blocked = await f.user('Регистрация со старой связью');
  const expired = await f.user('Просроченная регистрация');
  const fresh = await f.user('Свежая регистрация');
  const ids = [blocked.id,expired.id,fresh.id];
  await f.db.pool.query(`INSERT INTO sso_signup_pending(user_id,expires_at) VALUES
    ($1,now()-interval '2 hours'),($2,now()-interval '1 hour'),($3,now()+interval '1 hour')`,ids);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,blocked.id]);
  const retention = f.app.get(SignupRetention);
  assert.equal(await retention.purge(),1);
  assert.deepEqual((await f.db.pool.query<{id:string}>('SELECT id FROM users WHERE id=ANY($1::uuid[]) ORDER BY id',[ids]))
    .rows.map(({id})=>id),[blocked.id,fresh.id].sort());
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[f.main.id,blocked.id]);
  assert.equal(await retention.purge(),1);
  assert.equal(await retention.purge(),0);
});

test('pending people stay unavailable for issue assignment, watchers and delivery actors',async t=>{
  withWebhookEnv(t);
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const pending = await f.user('Ожидает подтверждения');
  await f.db.pool.query('INSERT INTO sso_signup_pending(user_id) VALUES($1)',[pending.id]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,pending.id]);
  const {rows:[field]} = await f.db.pool.query<{id:string}>(`INSERT INTO customfield_definitions(name,kind,owner_project_id)
    VALUES('Координатор','user',$1) RETURNING id`,[f.main.id]);
  const assignee = (assigneeId:string)=>({title:'Согласовать окна доставки',assigneeId});
  await rejected(await f.request(f.admin,f.list,'POST',assignee(pending.id)),404,'NOT_FOUND');
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',assignee(f.member.id)),201);
  assert.equal(issue.assigneeId,f.member.id);
  const root = '/issues/'+issue.key;
  const customUser = (id:string)=>({extensions:{customFields:{[field!.id]:id}}});
  await rejected(await f.request(f.admin,root,'PATCH',customUser(pending.id)),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,root,'PATCH',customUser(randomUUID())),404,'NOT_FOUND');
  await response(await f.request(f.admin,root,'PATCH',customUser(f.member.id)),200);
  await f.db.pool.query('INSERT INTO issue_watchers(issue_id,user_id) VALUES($1,$2)',[issue.id,pending.id]);
  assert.deepEqual(await response(await f.request(f.admin,root+'/watchers'),200),{watching:true,count:2});
  assert.equal((await f.request(pending,root+'/watchers','PUT')).status,401);
  await response(await f.request(f.viewer,root+'/watchers','PUT'),200);
  const receiver = await webhookReceiver(t,({reply})=>{reply.writeHead(204).end();});
  const hook = {name:'Подписка на задачи',url:receiver.url,events:['issue.updated'],enabled:false};
  await rejected(await f.request(f.admin,webhookPath(f),'POST',{...hook,actorId:pending.id}),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,webhookPath(f),'POST',{...hook,actorId:randomUUID()}),404,'NOT_FOUND');
  await response(await f.request(f.admin,webhookPath(f),'POST',hook),201);
});

test('watcher and voter lists and TQL only identify active eligible issue readers', async t => {
  const f = await issueFixture(t);
  const pending = await f.user('Заявка на регистрацию');
  const inactive = await f.user('Бывший диспетчер');
  await f.db.pool.query('INSERT INTO sso_signup_pending(user_id) VALUES($1)', [pending.id]);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [inactive.id]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member'),($1,$3,'member')",
    [f.main.id,pending.id,inactive.id]);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Сверить путевые листы'}),201);
  const root = '/issues/' + issue.key;
  await rejected(await f.request(f.admin,root+'/watchers/'+pending.id,'PUT'),404,'NOT_FOUND');
  await response(await f.request(f.admin,root+'/watchers/'+f.viewer.id,'PUT'),200);
  await response(await f.request(f.viewer,root+'/votes','PUT'),200);
  const legacy = [issue.id,pending.id,inactive.id,f.outsider.id];
  await f.db.pool.query('INSERT INTO issue_watchers(issue_id,user_id) VALUES($1,$2),($1,$3),($1,$4)', legacy);
  await f.db.pool.query('INSERT INTO issue_votes(issue_id,user_id) VALUES($1,$2),($1,$3),($1,$4)', legacy);
  const watchers = await response<Page<IssuePerson>>(await f.request(f.admin,root+'/watchers/members'),200);
  assert.deepEqual(watchers.items.map(({id})=>id).sort(),[f.admin.id,f.viewer.id].sort());
  const votes = await response<IssueVotes>(await f.request(f.admin,root+'/votes'),200);
  assert.deepEqual(votes.voters.map(({id})=>id),[f.viewer.id]);
  for (const field of ['watcher','voter']) {
    for (const [label,person] of [['eligible',f.viewer],['pending',pending],['inactive',inactive],['outsider',f.outsider]] as const) {
      await t.test(`${field} ${label}`, async () => {
        const q = `${field} = "${person.id}"`;
        const result = await response<Page<Issue>>(await f.request(f.admin,'/query/search?'+new URLSearchParams({q})),200);
        assert.deepEqual(result.items.map(({key})=>key),person === f.viewer ? [issue.key] : []);
      });
    }
  }
});
