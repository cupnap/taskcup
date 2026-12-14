import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {MailNotices} from '../src/modules/mail';
import {WebhookProjection} from '../src/modules/webhooks';
import {seedPerfIssues} from '../src/seed-perf';
import {createTestServer} from './harness';
import {issueFixture, response} from './issues-fixture';

test('goal owner can edit and score their goal and owner and project lead receive followed updates', async t => {
  const f = await issueFixture(t);
  const project = '/projects/' + f.main.id;
  const {id, version} = await response<{id: string; version: number}>(await f.request(f.admin, project + '/goals', 'POST',
    {name: 'Снизить потери при транспортировке', ownerId: f.member.id}), 201);
  const goal = project + '/goals/' + id;
  await response(await f.request(f.viewer, goal, 'PATCH', {version, targetDate: '2027-01-31'}), 403);
  assert.deepEqual(await response(await f.request(f.outsider, goal, 'PATCH', {version, targetDate: '2027-01-31'}), 404),
    await response(await f.request(f.outsider, project + '/goals/' + randomUUID(), 'PATCH', {version}), 404));
  await response(await f.request(f.member, goal, 'PATCH', {version, targetDate: '2027-01-31'}), 200);
  assert.deepEqual(await response(await f.request(f.member, goal + '/follow'), 200), {following: true});
  const updates = project + '/status-updates';
  assert.deepEqual(await response(await f.request(f.admin, updates + '/follow'), 200), {following: true});
  const body = 'Перевозчик перенёс контроль на пятницу. Маркировка <товар> согласована.';
  await response(await f.request(f.member, goal + '/updates', 'POST', {status: 'on_track',score:0.6,body}),400);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const schedule = '/admin/goals/schedule';
  const settings = await response<Record<string,unknown>>(await f.request(f.admin,schedule),200);
  await response(await f.request(f.admin,schedule,'PUT',{...settings,scoreMode:'score'}),200);
  await response(await f.request(f.member, goal + '/updates', 'POST', {status: 'on_track',body}),400);
  await response(await f.request(f.member, goal + '/updates', 'POST', {status: 'on_track', score: 1.1, body}), 400);
  const update = await response<{id: string; score: number; status: string}>(await f.request(f.member, goal + '/updates', 'POST',
    {status: 'on_track', score: 0.6, body}), 201);
  assert.deepEqual([update.score, update.status], [0.6, 'at_risk']);
  assert.equal((await response<{score: number}>(await f.request(f.member, goal), 200)).score, 0.6);
  assert.deepEqual((await response<{items: {id: string}[]}>(await f.request(f.member, '/goals/home'), 200)).items.map(item => item.id), [update.id]);
  const published = await response<{id: string}>(await f.request(f.admin, updates, 'POST', {status: 'on_track', body}), 201);
  const notices = f.app.get(MailNotices);
  const rendered = await notices.render('goals.status.published', published.id,
    {id: f.admin.id, sysadmin: true, sessionId: '', language: 'ru'}, f.db.pool);
  assert.ok(rendered);
  assert.ok(rendered.text.includes(body));
  assert.match(rendered.text, /\/status-updates#status-update-/);
  assert.ok(rendered.html);
  assert.ok(rendered.html.includes('&lt;товар&gt;'));
  await response(await f.request(f.member, goal + '/follow', 'PUT', {following: false}), 200);
  assert.deepEqual(await response(await f.request(f.member, goal + '/follow'), 200), {following: false});
});

test('the status upgrade preserves legacy updates and backfills existing owner subscriptions', async t => {
  let id: string;
  let projectId: string;
  let ownerId: string;
  const server = await createTestServer(async () => {
    const pool = new Pool({connectionString:process.env.DATABASE_URL});
    try {
      const project = await seedPerfIssues(pool,'GROW',2);
      projectId = project.id;
      ownerId = project.ownerId;
      const {rows:[goal]} = await pool.query<{id:string}>(`INSERT INTO project_goals(project_id,name,owner_id,status)
        VALUES($1,'Настроить контроль возвратов',$2,'at_risk') RETURNING id`, [projectId,ownerId]);
      id = goal!.id;
      await pool.query(`INSERT INTO goal_status_updates(project_id,goal_id,author_id,status,body)
        VALUES($1,$2,$3,'at_risk','Задержка из-за отсутствия оборудования')`, [projectId,id,ownerId]);
    } finally {
      await pool.end();
    }
    return createApp();
  },undefined,'3952');
  t.after(server.close);
  const {rows:[goal]} = await server.db.pool.query('SELECT name,status,score FROM project_goals WHERE id=$1',[id!]);
  assert.deepEqual(goal,{name:'Настроить контроль возвратов',status:'at_risk',score:null});
  const {rows:[entry]} = await server.db.pool.query('SELECT body,score FROM goal_status_updates WHERE goal_id=$1',[id!]);
  assert.deepEqual(entry,{body:'Задержка из-за отсутствия оборудования',score:null});
  assert.equal((await server.db.pool.query('SELECT FROM goal_followers WHERE goal_id=$1 AND user_id=$2 AND following',[id!,ownerId!])).rowCount,1);
  assert.equal((await server.db.pool.query(`SELECT FROM goal_project_followers
    WHERE project_id=$1 AND user_id=$2 AND following`,[projectId!,ownerId!])).rowCount,1);
});

test('project administration tokens keep goal edits and write tokens may edit only owned goals', async t => {
  const f = await issueFixture(t);
  const goals = '/projects/' + f.main.id + '/goals';
  const owned = await response<{id:string;version:number}>(await f.request(f.admin,goals,'POST',
    {name:'Сократить простой при разгрузке',ownerId:f.member.id}),201);
  const other = await response<{id:string;version:number}>(await f.request(f.admin,goals,'POST',
    {name:'Обновить инструкции для перевозчиков'}),201);
  const token = async (actor:typeof f.member, scope:string) => (await response<{secret:string}>(
    await f.request(actor,'/profile/tokens','POST',{name:'Проверка прав на цели',scopes:[scope]}),201)).secret;
  const projectToken = await token(f.admin,'project:admin');
  const ownerToken = await token(f.member,'write');
  const edit = (secret:string,goal:{id:string;version:number},name:string) => fetch(f.base + goals + '/' + goal.id,{
    method:'PATCH', headers:{authorization:'Bearer ' + secret,'content-type':'application/json'},
    body:JSON.stringify({version:goal.version,name}),
  });
  const revised = await response<{name:string}>(await edit(projectToken,other,'Обновить инструкции для северного региона'),200);
  assert.equal(revised.name,'Обновить инструкции для северного региона');
  assert.equal((await response<{name:string}>(await edit(ownerToken,owned,'Сократить простой на час'),200)).name,'Сократить простой на час');
  await response(await edit(ownerToken,other,'Подменить чужую цель'),403);
});

test('stakeholders see goal hierarchy and project updates, with stale writes and hidden projects rejected', async t => {
  const f = await issueFixture(t);
  const goals = '/projects/' + f.main.id + '/goals';
  const updates = '/projects/' + f.main.id + '/status-updates';
  const goal = {name: 'Ускорить обработку заявок на возврат', description: 'Сократить сроки в два раза', parentId: null, targetDate: '2027-03-27'};
  const parent = await response<{id: string; version: number; targetDate: string}>(await f.request(f.admin, goals, 'POST', goal), 201);
  assert.equal(parent.targetDate, goal.targetDate);
  const child = await response<{id: string; parentId: string}>(await f.request(f.admin, goals, 'POST', {
    ...goal, name: 'Автоматизировать проверку накладных', parentId: parent.id,
  }), 201);
  assert.equal(child.parentId, parent.id);
  assert.equal((await response<{items: unknown[]}>(await f.request(f.viewer, goals), 200)).items.length, 2);
  await response(await f.request(f.viewer, goals, 'POST', goal), 403);
  await response(await f.request(f.admin, goals + '/trash', 'PATCH', {name: 'Ошибка', version: 1}), 400);
  assert.deepEqual(await response(await f.request(f.outsider, goals + '/' + parent.id), 404),
    await response(await f.request(f.outsider, goals + '/' + randomUUID()), 404));
  await response(await f.request(f.admin, goals + '/' + parent.id, 'PATCH', {
    version: parent.version, parentId: child.id,
  }), 409);
  const other = await response<{id: string; version: number}>(await f.request(f.admin, goals, 'POST', {
    ...goal, name: 'Сверить данные с транспортными подрядчиками',
  }), 201);
  const reparent = (source: {id: string; version: number}, parentId: string) =>
    f.request(f.admin, goals + '/' + source.id, 'PATCH', {version: source.version, parentId});
  const simultaneous = await Promise.all([reparent(parent, other.id), reparent(other, parent.id)]);
  assert.deepEqual(simultaneous.map(result => result.status).sort(), [200, 409]);
  const update = {status: 'at_risk', body: 'Поставщик перенёс выпуск на следующую неделю'};
  await response(await f.request(f.admin, goals + '/' + child.id + '/updates', 'POST', update), 201);
  const published = await response<{id: string; version: number}>(await f.request(f.admin, updates, 'POST', update), 201);
  const feed = await response<{items: typeof update[]}>(await f.request(f.viewer, updates), 200);
  assert.equal(feed.items[0]?.body, update.body);
  const newer = {...update, body: 'Подтверждён перенос на пятницу', version: published.version};
  await response(await f.request(f.member, updates + '/' + published.id, 'PATCH', newer), 403);
  await response(await f.request(f.admin, updates + '/' + published.id, 'PATCH', newer), 200);
  await response(await f.request(f.admin, updates + '/' + published.id, 'PATCH', newer), 409);
  const currentParent = await response<{version: number}>(await f.request(f.admin, goals + '/' + parent.id), 200);
  await response(await f.request(f.admin, goals + '/' + parent.id, 'PATCH', {version: currentParent.version, name: 'Новый срок'}), 200);
  await response(await f.request(f.admin, goals + '/' + parent.id, 'PATCH', {version: currentParent.version, name: 'Старая форма'}), 409);
  const history = await response<{items: {changes: unknown[]}[]}>(await f.request(f.viewer, goals + '/' + parent.id + '/history'), 200);
  assert.deepEqual(history.items[0]?.changes, [{field: 'name', before: goal.name, after: 'Новый срок'}]);
  const directory = await response<{items: {id: string; status: string}[]}>(await f.request(f.viewer, '/goals/projects'), 200);
  assert.deepEqual(directory.items.map(({id, status}) => [id, status]), [[f.main.id, update.status]]);
  await f.db.pool.query("UPDATE goal_status_updates SET created_at=clock_timestamp()-interval '8 days' WHERE id=$1", [published.id]);
  await response(await f.request(f.admin, updates + '/' + published.id, 'DELETE', {version: published.version + 1}), 409);
  const deletable = await response<{id: string; version: number}>(await f.request(f.admin, updates, 'POST', update), 201);
  await response(await f.request(f.admin, updates + '/' + deletable.id, 'DELETE', {version: deletable.version}), 200);
});

test('Goals field links existing work and TQL can filter and order by goal', async t => {
  const f = await issueFixture(t);
  const goals = '/projects/' + f.main.id + '/goals';
  const goal = await response<{id: string; version: number}>(await f.request(f.admin, goals, 'POST', {
    name: 'Расчёт страховых выплат', description: '', parentId: null,
  }), 201);
  const issue = await response<{key: string; extensions: {goals: {id: string}[]}}>(await f.request(f.member, f.list, 'POST', {
    title: 'Проверить длинный реестр страховых выплат', extensions: {goals: [goal.id]},
  }), 201);
  assert.deepEqual(issue.extensions.goals.map(({id}) => id), [goal.id]);
  const q = 'goals = "Расчёт страховых выплат" ORDER BY goals ASC';
  const search = await response<{items: {key: string}[]}>(await f.request(f.viewer, '/query/search?' + new URLSearchParams({q})), 200);
  assert.deepEqual(search.items.map(({key}) => key), [issue.key]);
  const url = '/issues/' + issue.key;
  await response(await f.request(f.admin, goals + '/' + goal.id, 'PATCH', {archived: true, version: goal.version}), 200);
  await response(await f.request(f.admin, goals + '/' + goal.id + '/updates', 'POST', {status: 'off_track', body: 'Отложено'}), 409);
  await response(await f.request(f.member, url, 'PATCH', {extensions: {goals: {ids: [goal.id], expected: [goal.id]}}}), 200);
  await response(await f.request(f.member, url, 'PATCH', {extensions: {goals: {ids: [], expected: []}}}), 409);
  await response(await f.request(f.member, url, 'PATCH', {extensions: {goals: {ids: [], expected: [goal.id]}}}), 200);
  const linked = await response<{items: unknown[]}>(await f.request(f.viewer, goals + '/' + goal.id + '/issues'), 200);
  assert.deepEqual(linked.items, []);
  await response(await f.request(f.member, url, 'PATCH', {extensions: {goals: {ids: [goal.id], expected: []}}}), 409);
  await response(await f.request(f.member, url, 'PATCH', {extensions: {goals: {ids: ['trash'], expected: []}}}), 400);
});

test('home feed and issue goals recheck access while preserving links hidden by a permission change', async t => {
  const f = await issueFixture(t);
  const privateProject = await f.project('SECRET');
  const project = '/projects/' + privateProject.id;
  const {id} = await response<{id: string}>(await f.request(f.admin, project + '/goals', 'POST', {name: 'Закрытый прогноз выручки'}), 201);
  const post = {status: 'on_track', body: 'Проверена первая партия результатов'};
  const {key} = await response<{key: string}>(await f.request(f.admin, f.list, 'POST', {
    title: 'Калибровка данных для отчёта', extensions: {goals: [id]},
  }), 201);
  const issue = '/issues/' + key;
  await response(await f.request(f.admin, issue, 'PATCH', {extensions: {goals: {ids: [], expected: [id]}}}), 200);
  await response(await f.request(f.admin, issue, 'PATCH', {extensions: {goals: {ids: [id], expected: []}}}), 200);
  const invisible = await response<{extensions?: {goals?: unknown}}>(await f.request(f.member, issue), 200);
  assert.equal(invisible.extensions?.goals, undefined);
  const searchGoal = (who: typeof f.member, goalId: string) => f.request(who,
    '/query/search?'+new URLSearchParams({q:'goals = "'+goalId+'" ORDER BY goals ASC'}));
  const hiddenValue = await response<{error:{code:string}}>(await searchGoal(f.member,id),400);
  const unknownValue = await response<{error:{code:string}}>(await searchGoal(f.member,randomUUID()),400);
  assert.equal(hiddenValue.error.code,unknownValue.error.code);
  const visibleValue = await response<{items:{key:string}[]}>(await searchGoal(f.admin,id),200);
  assert.deepEqual(visibleValue.items.map(item => item.key),[key]);
  const history = (who: typeof f.member) => f.request(who, issue + '/history');
  const hiddenHistory = await response<{items: {field: string}[]}>(await history(f.member), 200);
  assert.ok(hiddenHistory.items.every(change => change.field !== 'goals'));
  const adminHistory = await response<{items: {field: string; after: unknown}[]}>(await history(f.admin), 200);
  assert.ok(adminHistory.items.some(change => change.field === 'goals' &&
    Array.isArray(change.after) && change.after.includes('Закрытый прогноз выручки')));
  const forbidden = (goalId: string) => f.request(f.member, issue, 'PATCH', {extensions: {goals: {ids: [goalId], expected: []}}});
  assert.deepEqual(await response(await forbidden(id), 404), await response(await forbidden(randomUUID()), 404));

  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [privateProject.id, f.member.id]);
  await response(await f.request(f.member, project + '/goals/' + id + '/follow', 'PUT', {following: true}), 200);
  await response(await f.request(f.admin, project + '/goals/' + id + '/updates', 'POST', post), 201);
  await response(await f.request(f.member, project + '/status-updates/follow', 'PUT', {following: true}), 200);
  await response(await f.request(f.admin, project + '/status-updates', 'POST', {status: 'pending', body: 'План на следующий месяц'}), 201);
  const readFeed = () => f.request(f.member, '/goals/home');
  const first = await response<{items: {goalName: string | null}[]; nextCursor: string}>(
    await f.request(f.member, '/goals/home?limit=1'), 200,
  );
  assert.equal(first.items[0]?.goalName, null);
  const second = await response<{items: {goalName: string}[]; nextCursor: null}>(
    await f.request(f.member, '/goals/home?' + new URLSearchParams({limit: '1', cursor: first.nextCursor})), 200,
  );
  assert.equal(second.items[0]?.goalName, 'Закрытый прогноз выручки');
  assert.equal(second.nextCursor, null);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [privateProject.id, f.member.id]);
  assert.deepEqual((await response<{items: unknown[]}>(await readFeed(), 200)).items, []);
  const {rows: groups} = await f.db.pool.query<{id: string}>(`
    INSERT INTO permission_groups(name) VALUES('Группа отчётов'),('Финансовая команда') RETURNING id`);
  const [parent,child] = groups;
  await f.db.pool.query('INSERT INTO directory_sync_group_edges(parent_id,child_id) VALUES($1,$2)', [parent!.id,child!.id]);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)', [child!.id,f.member.id]);
  await f.db.pool.query(`INSERT INTO permission_assignments(project_id,role_id,group_id)
    VALUES($1,'viewer',$2)`, [privateProject.id,parent!.id]);
  assert.equal((await response<{items: unknown[]}>(await readFeed(), 200)).items.length, 2);
  await f.db.pool.query('DELETE FROM directory_sync_group_edges WHERE parent_id=$1 AND child_id=$2', [parent!.id,child!.id]);
  assert.deepEqual((await response<{items: unknown[]}>(await readFeed(), 200)).items, []);
  await response(await f.request(f.member, issue, 'PATCH', {extensions: {goals: {ids: [], expected: []}}}), 200);
  const retained = await response<{extensions: {goals: {id: string}[]}}>(await f.request(f.admin, issue), 200);
  assert.deepEqual(retained.extensions.goals.map(goal => goal.id), [id]);
});

test('status update webhooks use allowlisted references and queued mail rechecks the follower at delivery', async t => {
  const f = await issueFixture(t);
  const projectId = f.main.id;
  const updates = '/projects/' + projectId + '/status-updates';
  const spec = await response<{paths: Record<string, unknown>}>(await f.request(f.admin, '/openapi.json'), 200);
  assert.ok(spec.paths['/api/projects/{projectId}/status-updates'] ?? spec.paths['/projects/{projectId}/status-updates']);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1', [f.viewer.id]);
  await response(await f.request(f.viewer, updates + '/follow', 'PUT', {following: true}), 200);
  const {id} = await response<{id: string}>(await f.request(f.admin, updates, 'POST', {
    status: 'on_track', body: 'Сводка с деталями, доступными только участникам проекта',
  }), 201);
  const {rows: [event]} = await f.db.pool.query<{id: string; payload: Record<string, unknown>}>(
    "SELECT id,payload FROM outbox_events WHERE type='goals.status.published' AND payload->>'updateId'=$1", [id],
  );
  assert.deepEqual(event?.payload, {projectId, actorId: f.admin.id, updateId: id});
  const actor = (id: string) => ({id, sysadmin: false, sessionId: ''});
  const projection = f.app.get(WebhookProjection);
  const notices = f.app.get(MailNotices);
  const client = await f.db.pool.connect();
  try {
    const ref = await projection.reference(client, event!.id, projectId);
    assert.deepEqual(await projection.visibleObjects(client, actor(f.viewer.id), ref),
      [{kind: 'status-update', id, projectId}]);
    assert.deepEqual(await projection.visibleObjects(client, actor(f.outsider.id), ref), []);
    const deadline = Date.now() + 6000;
    for (;;) {
      const queued = await client.query('SELECT 1 FROM mail_delivery WHERE user_id=$1 AND notice_reference=$2', [f.viewer.id, id]);
      if (queued.rowCount) break;
      if (Date.now() >= deadline) assert.fail('The verified follower did not receive a queued notice');
      await delay(25);
    }
    assert.ok(await notices.render('goals.status.published', id, actor(f.viewer.id), client));
    await client.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [projectId, f.viewer.id]);
    assert.equal(await notices.render('goals.status.published', id, actor(f.viewer.id), client), undefined);
    await client.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [projectId, f.viewer.id]);
    await response(await f.request(f.viewer, updates + '/follow', 'PUT', {following: false}), 200);
    assert.equal(await notices.render('goals.status.published', id, actor(f.viewer.id), client), undefined);
  } finally {
    client.release();
  }
  assert.equal((await f.db.pool.query(
    "SELECT 1 FROM audit_entries WHERE action='goals.publish' AND object_id=$1 AND project_id=$2", [id, projectId],
  )).rowCount, 1);
});
