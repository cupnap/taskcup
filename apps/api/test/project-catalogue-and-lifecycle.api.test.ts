import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Pool} from 'pg';
import {io} from 'socket.io-client';
import {createApp} from '../src/bootstrap';
import {tokenHash} from '../src/core';
import {seed} from '../src/seed';
import {ProjectTrashCleanup} from '../src/modules/issue-ops';
import {createTestServer} from './harness';
import {until, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';
import type {Issue, Page, Project} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

async function fixture(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  const operator = await f.user('Администратор площадки');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [operator.id]);
  return {...f, operator, path: '/projects/' + f.main.id};
}

test('project metadata changes type, filters the catalogue and assigns the project lead', async t => {
  const f = await fixture(t);
  await rejected(await f.request(f.viewer, f.path, 'PATCH', {type:'business'}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, f.path, 'PATCH', {url:'javascript:alert(1)'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, f.path, 'PATCH', {url:'https://taskcup.example.test/документы\0'}), 400, 'INVALID_INPUT');
  const changes = {type:'business', url:'https://taskcup.example.test/документы', defaultAssignee:'projectLead'};
  const project = await response<Project>(await f.request(f.admin, f.path, 'PATCH', changes), 200);
  assert.equal(project.id, f.main.id);
  for (const [key, value] of Object.entries(changes)) assert.equal(Reflect.get(project,key), value);
  const business = await response<Page<Project>>(await f.request(f.viewer, '/projects?type=business'), 200);
  assert.ok(business.items.some(item => item.id === project.id));
  const software = await response<Page<Project>>(await f.request(f.viewer, '/projects?type=software'), 200);
  assert.ok(!software.items.some(item => item.id === project.id));
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title:'Согласовать график отгрузки'}), 201);
  assert.equal(issue.assigneeId, f.admin.id);
  const unassigned = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title:'Проверить комплектность', assigneeId:null}), 201);
  assert.equal(unassigned.assigneeId, null);
});

test('renamed projects reserve old keys and resolve existing issues without revealing private projects', async t => {
  const f = await fixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title:'Подготовить протокол приёмки'}), 201);
  await response<Project>(await f.request(f.operator, f.path, 'PATCH', {key:'SUPPLY'}), 200);
  const old = await response<Project>(await f.request(f.viewer, '/projects/by-key/' + f.main.key), 200);
  assert.equal(old.key, 'SUPPLY');
  await rejected(await f.request(f.outsider, '/projects/by-key/' + f.main.key), 404, 'NOT_FOUND');
  const found = await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200);
  assert.equal(found.key, 'SUPPLY-1');
  assert.equal(found.id, issue.id);
  const picked = await response<Page<{id:string; key:string}>>(await f.request(f.viewer,'/issues/search?q='+issue.key),200);
  assert.deepEqual(picked.items.map(({id,key})=>[id,key]),[[issue.id,found.key]]);
  await rejected(await f.request(f.operator, '/projects', 'POST', {key:f.main.key, name:'Новый проект'}), 409, 'CONFLICT');
  const other = await f.project('DOCK');
  const [left,right] = await Promise.all([
    f.request(f.operator, f.path, 'PATCH', {key:'TRANSPORT'}),
    f.request(f.operator, '/projects/' + other.id, 'PATCH', {key:'TRANSPORT'}),
  ]);
  assert.deepEqual([left.status,right.status].sort(),[200,409]);
  assert.equal((await response<Project>(await f.request(f.admin,'/projects/by-key/'+f.main.key),200)).id,f.main.id);
});

test('project trash hides its issues from ordinary readers and restores the same project', async t => {
  const f = await fixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title:'Проверка перед перемещением'}), 201);
  await rejected(await f.request(f.viewer, f.path + '/trash', 'POST', {}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.operator, '/projects/' + randomUUID() + '/trash', 'POST', {}), 404, 'NOT_FOUND');
  assert.equal((await f.request(f.operator, f.path + '/trash', 'POST', {})).status, 204);
  assert.equal((await f.request(f.operator, f.path + '/trash', 'POST', {})).status, 204);
  await rejected(await f.request(f.viewer, f.path), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, '/issues/' + issue.key), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, '/projects/trash'), 403, 'FORBIDDEN');
  const trash = await response<Page<Project>>(await f.request(f.operator, '/projects/trash'), 200);
  assert.deepEqual(trash.items.map(item => item.id), [f.main.id]);
  assert.equal((await f.request(f.operator, f.path + '/trash', 'DELETE')).status, 204);
  assert.equal((await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200)).id, issue.id);
});

test('expired projects are purged in resumable batches while live projects and guest boundaries survive', async t => {
  const f = await fixture(t);
  const service = f.app.get(ProjectTrashCleanup);
  const live = await f.project('LIVE');
  await f.db.pool.query("UPDATE projects SET management='team',access_mode='open' WHERE id=$1",[live.id]);
  await response(await f.request(f.outsider,'/projects/'+live.id),200);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title:'Подготовить платёжный календарь'}),201);
  await f.db.pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
    SELECT project_id,n,type_id,status_id,priority_id,'Результат проверки ' || n,author_id
    FROM issues CROSS JOIN generate_series(2,1001) n WHERE id=$1`, [issue.id]);
  await f.db.pool.query('INSERT INTO policy_guests(user_id,project_id) VALUES ($1,$2)',[f.outsider.id,f.main.id]);
  assert.equal((await f.request(f.operator, f.path + '/trash', 'POST', {})).status, 204);
  await f.db.pool.query("UPDATE projects SET trashed_at=now()-interval '61 days' WHERE id=$1",[f.main.id]);
  await rejected(await f.request(f.operator,f.path + '/trash','DELETE'),404,'NOT_FOUND');
  await service.purge();
  assert.equal((await f.db.pool.query('SELECT id FROM issues WHERE project_id=$1',[f.main.id])).rowCount,1);
  await service.purge();
  assert.equal((await f.db.pool.query('SELECT id FROM projects WHERE id=$1',[f.main.id])).rowCount,0);
  assert.equal((await f.db.pool.query('SELECT id FROM projects WHERE id=$1',[live.id])).rowCount,1);
  await rejected(await f.request(f.outsider,'/projects/' + live.id),404,'NOT_FOUND');
  const {rows:[guest]} = await f.db.pool.query<{project_id:string}>('SELECT project_id FROM policy_guests WHERE user_id=$1',[f.outsider.id]);
  assert.equal(guest?.project_id,f.main.id);
});

test('the old demo seed keeps project and issue identities and supplies the default configuration on upgrade', async t => {
  let before: {id:string; key:string; name:string; lead_id:string; archived:boolean}[] = [];
  let issueId: string | undefined;
  let leadCookie = '';
  const f = await createTestServer(async () => {
    const legacy = new Pool({connectionString:process.env.DATABASE_URL});
    const previous = [process.env.DEMO_ADMIN_PASSWORD,process.env.DEMO_USER_PASSWORD];
    process.env.DEMO_ADMIN_PASSWORD = randomBytes(24).toString('hex');
    process.env.DEMO_USER_PASSWORD = randomBytes(24).toString('hex');
    try {
      await seed(legacy);
      before = (await legacy.query<typeof before[number]>('SELECT id,key,name,lead_id,archived FROM projects ORDER BY key')).rows;
      assert.deepEqual(before.map(({key})=>key), ['MOB','OPS']);
      const {rows:[issue]} = await legacy.query<{id:string}>(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
        SELECT p.id,1,t.id,s.id,priority.id,'Опубликовать график выкладки',p.lead_id
        FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
        JOIN issue_statuses s ON s.project_id=p.id AND s.category='todo'
        CROSS JOIN issue_priorities priority WHERE p.key='MOB' LIMIT 1 RETURNING id`);
      issueId = issue?.id;
      assert.ok(issueId);
      await legacy.query('UPDATE issue_counters SET last_number=1 WHERE project_id=$1',[before[0]!.id]);
      const secret = randomBytes(32).toString('hex');
      await legacy.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '1 day')", [before[0]!.lead_id,tokenHash(secret)]);
      leadCookie = 'taskcup_session=' + secret;
    } finally {
      await legacy.end();
      for (const [index,key] of ['DEMO_ADMIN_PASSWORD','DEMO_USER_PASSWORD'].entries()) {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      }
    }
    return createApp();
  },undefined,'2500');
  t.after(()=>f.close());
  const snapshot = await f.db.pool.query<typeof before[number] & {type:string; management:string; access_mode:string}>(
    'SELECT id,key,name,lead_id,archived,type,management,access_mode FROM projects ORDER BY key');
  assert.deepEqual(snapshot.rows,before.map(project=>({...project,type:'software',management:'company',access_mode:'private'})));
  const request = (url:string) => fetch(f.base+url,{headers:{cookie:leadCookie}});
  assert.equal((await response<Project>(await request('/projects/by-key/MOB'),200)).id,before[0]!.id);
  assert.equal((await response<Issue>(await request('/issues/MOB-1'),200)).id,issueId);
  const created = await fetch(f.base+'/projects/'+before[0]!.id+'/issues',{
    method:'POST',headers:{cookie:leadCookie,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'},
    body:JSON.stringify({title:'Сверить версию после обновления'}),
  });
  assert.equal((await response<Issue>(created,201)).key,'MOB-2');
});

test('only a system webhook receives project trash lifecycle IDs after the project disappears', async t => {
  withWebhookEnv(t);
  const f = await fixture(t);
  const receiver = await webhookReceiver(t,({reply})=>reply.writeHead(204).end());
  const events = ['project.trashed','project.recovered','project.purged'];
  const body = {name:'Контроль жизненного цикла',url:receiver.url,events};
  await response(await f.request(f.operator,'/admin/webhooks','POST',body),201);
  const scoped = await f.request(f.admin,f.path + '/webhooks','POST',body);
  assert.ok(scoped.status>=400 && scoped.status<500,`Scoped subscription status: ${scoped.status}`);
  const expectEvent = async (index:number,event:string) => {
    const request = await until(()=>receiver.requests[index],`Missing ${event} delivery`,15_000);
    assert.equal(request.body.event,event);
    assert.deepEqual(request.body.objects,[{kind:'project-lifecycle',id:f.main.id}]);
  };
  assert.equal((await f.request(f.operator, f.path + '/trash','POST',{})).status,204);
  await expectEvent(0,'project.trashed');
  assert.equal((await f.request(f.operator, f.path + '/trash','DELETE')).status,204);
  await expectEvent(1,'project.recovered');
  assert.equal((await f.request(f.operator, f.path + '/trash','POST',{})).status,204);
  await expectEvent(2,'project.trashed');
  await f.db.pool.query("UPDATE projects SET trashed_at=now()-interval '61 days' WHERE id=$1",[f.main.id]);
  await f.app.get(ProjectTrashCleanup).purge();
  await expectEvent(3,'project.purged');
});

test('team project administrators can trash their projects and site administrators can schedule permanent cleanup', async t => {
  const f = await fixture(t);
  const team = await response<Project>(await f.request(f.operator,'/projects','POST', {
    key:'TEAM',name:'Лаборатория тестирования',management:'team',leadId:f.admin.id,
  }),201);
  const path = '/projects/' + team.id;
  await rejected(await f.request(f.admin,f.path + '/trash/team','POST',{}),403,'FORBIDDEN');
  await rejected(await f.request(f.viewer,path + '/trash/team','POST',{}),404,'NOT_FOUND');
  assert.equal((await f.request(f.admin,path + '/trash/team','POST',{})).status,204);
  const trashed = await response<Page<Project>>(await f.request(f.operator,'/projects/trash'),200);
  const item = trashed.items.find(project=>project.id===team.id)!;
  assert.equal(Reflect.get(item,'trashedByName'),'Архивариус Декораций');
  assert.equal(Date.parse(String(Reflect.get(item,'purgeAt'))) - Date.parse(item.trashedAt!), 60*86_400_000);
  await rejected(await f.request(f.admin,path + '/trash/purge','POST',{confirm:true}),403,'FORBIDDEN');
  await rejected(await f.request(f.operator,path + '/trash/purge','POST',{confirm:false}),400,'INVALID_INPUT');
  assert.equal((await f.request(f.operator,path + '/trash/purge','POST',{confirm:true})).status,204);
  await rejected(await f.request(f.operator,path + '/trash','DELETE'),404,'NOT_FOUND');
  await f.app.get(ProjectTrashCleanup).purge();
  assert.equal((await f.db.pool.query('SELECT id FROM projects WHERE id=$1',[team.id])).rowCount,0);
});

test('team access transitions preserve explicit roles and remove implicit writes before private reads disappear', async t => {
  const f = await fixture(t);
  const project = await response<Project>(await f.request(f.operator,'/projects','POST',{
    key:'ACCESS',name:'Совместная работа на складе',management:'team',accessMode:'open',leadId:f.admin.id,
  }),201);
  const path = '/projects/'+project.id;
  assert.equal((await response<Project>(await f.request(f.outsider,path),200)).role,'member');
  const issue = await response<Issue>(await f.request(f.outsider,path+'/issues','POST',{title:'Проверить целостность пломб'}),201);
  await response(await f.request(f.admin,path+'/members','POST',{userId:f.member.id,role:'member'}),201);
  await response(await f.request(f.admin,path,'PATCH',{accessMode:'limited',features:{backlog:false}}),200);
  assert.equal((await response<Project>(await f.request(f.outsider,path),200)).role,'viewer');
  await rejected(await f.request(f.outsider,path+'/issues','POST',{title:'Отметить заявку'}),403,'FORBIDDEN');
  await rejected(await f.request(f.outsider,'/issues/'+issue.key,'PATCH',{title:'Правка заявки'}),403,'FORBIDDEN');
  await response(await f.request(f.outsider,'/issues/'+issue.key+'/comments','POST',{body:'Пломбы проверены'}),201);
  await response(await f.request(f.member,path+'/issues','POST',{title:'Сверить отчёт с ведомостью'}),201);
  await response(await f.request(f.admin,path,'PATCH',{accessMode:'private',features:{sprints:false}}),200);
  await rejected(await f.request(f.outsider,path),404,'NOT_FOUND');
  await rejected(await f.request(f.outsider,'/issues/'+issue.key),404,'NOT_FOUND');
  const current = await response<Project>(await f.request(f.member,path),200);
  assert.equal(current.role,'member');
  assert.deepEqual(current.features,{backlog:false,sprints:false});
  await rejected(await f.request(f.admin,path,'PATCH',{features:{unknown:true}}),400,'INVALID_INPUT');
});

test('catalogue and project details agree for inherited group roles, team access and scoped guests', async t => {
  const f = await fixture(t);
  const groupProject = await f.project('GROUP');
  const group = randomUUID();
  await f.db.pool.query('INSERT INTO permission_groups(id,name) VALUES($1,$2)',[group,'Группа диспетчеров']);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group,f.member.id]);
  await f.db.pool.query(`INSERT INTO permission_assignments(project_id,role_id,group_id) VALUES($1,'viewer',$2)`,[groupProject.id,group]);
  const team = await response<Project>(await f.request(f.operator,'/projects','POST',{
    key:'OPEN',name:'Доступ к операционному плану',management:'team',accessMode:'limited',
  }),201);
  const projects = [f.main,groupProject,team];
  const ensureAgreement = async (person:typeof f.member, expected:string[]) => {
    const {items} = await response<Page<Project>>(await f.request(person,'/projects'),200);
    assert.deepEqual(items.map(item=>item.id).sort(),expected.sort());
    for (const {id} of projects) {
      const detail = await f.request(person,'/projects/'+id);
      const item = items.find(project=>project.id===id);
      if (item) assert.deepEqual(await response<Project>(detail,200),item);
      else await rejected(detail,404,'NOT_FOUND');
    }
  };
  await ensureAgreement(f.member,[f.main.id,groupProject.id,team.id]);
  await ensureAgreement(f.outsider,[team.id]);
  await f.db.pool.query('INSERT INTO policy_guests(user_id,project_id) VALUES ($1,$2)',[f.outsider.id,groupProject.id]);
  await ensureAgreement(f.outsider,[groupProject.id]);
});

test('migration broadcasts refresh both rooms without disclosing the other project or job', async t => {
  const f = await fixture(t);
  const target = await f.project('INTERNAL',f.outsider);
  await rejected(await f.request(f.viewer,'/projects/'+target.id),404,'NOT_FOUND');
  async function subscribe(cookie:string, projectId:string) {
    const socket = io(new URL(f.base).origin,{transports:['websocket'],extraHeaders:{cookie,origin:'http://taskcup.test'},
      autoConnect:false,reconnection:false,timeout:3000});
    t.after(()=>{socket.disconnect();});
    await new Promise<void>((resolve,reject)=>{
      socket.once('connect',resolve);
      socket.once('connect_error',reject);
      socket.connect();
    });
    assert.deepEqual(await socket.timeout(3000).emitWithAck('project.subscribe',{projectId}),{ok:true});
    const messages: {type:string;payload:unknown}[] = [];
    socket.on('project.event',event=>messages.push(event));
    return messages;
  }
  const source = await subscribe(f.viewer.cookie,f.main.id);
  const destination = await subscribe(f.outsider.cookie,target.id);
  await f.db.transaction(async tx=>{
    tx.publish({type:'projects.migration.completed',payload:{projectId:f.main.id,targetProjectId:target.id,
      projectIds:[f.main.id,target.id],actorId:f.admin.id,jobId:randomUUID(),count:20}});
  });
  for (const [messages,projectId] of [[source,f.main.id],[destination,target.id]] as const) {
    const actual = await until(()=>messages[0],'Missing project refresh',15_000);
    assert.equal(actual.type,'permissions.changed');
    assert.deepEqual(actual.payload,{projectId});
  }
});

test('a migration webhook reaches both authorized scopes and withholds destination IDs from a source-only actor', async t => {
  withWebhookEnv(t);
  const f = await fixture(t);
  const target = await f.project('TARGET',f.operator);
  await response(await f.request(f.admin,f.path+'/members','POST',{userId:f.operator.id,role:'admin'}),201);
  const receiver = await webhookReceiver(t,({reply})=>reply.writeHead(204).end());
  const subscribe = (person:typeof f.operator, path:string, sink:string) => f.request(person,path,'POST',{
    name:'Контроль переноса задач',url:receiver.url+sink,events:['projects.migration.completed'],
  }).then(r=>response<{item:{id:string}}>(r,201));
  const {item:sourceOnly} = await subscribe(f.admin,f.path+'/webhooks','/source-only');
  await subscribe(f.operator,`/projects/${target.id}/webhooks`,'/target');
  await subscribe(f.operator,'/admin/webhooks','/site');
  const jobId = randomUUID();
  await f.db.transaction(async tx=>{
    tx.publish({type:'projects.migration.completed',payload:{projectId:f.main.id,targetProjectId:target.id,
      projectIds:[f.main.id,target.id],actorId:f.operator.id,jobId,count:3}});
  });
  await until(async()=>{
    const {rows:[result]} = await f.db.pool.query<{status:string}>('SELECT status FROM webhook_deliveries WHERE subscription_id=$1',[sourceOnly.id]);
    return result?.status==='skipped' && receiver.requests.length>=2 ? true : undefined;
  },'Migration webhook did not complete audience validation',15_000);
  assert.deepEqual(receiver.requests.map(({path})=>path).sort(),['/site','/target']);
  for (const {body} of receiver.requests) assert.deepEqual(body.objects,[{
    kind:'project-migration',id:jobId,projectId:f.main.id,targetProjectId:target.id,count:3,
  }]);
});
