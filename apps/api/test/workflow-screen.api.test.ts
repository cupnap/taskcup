import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {type Issue, type IssueHistory, type IssueOptions, type Page, type WorkflowScheme} from '@taskcup/shared';
import {Issues} from '../src/modules/issues';
import {issueFixture, rejected, response} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
async function configure(f: Fixture, change: (scheme: WorkflowScheme) => void) {
  const {rows: [row]} = await f.db.pool.query<{live: WorkflowScheme}>(
    'SELECT live FROM workflow_schemes WHERE project_id=$1', [f.main.id],
  );
  change(row!.live);
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id, row!.live]);
}
async function field(f: Fixture, name: string, kind: string) {
  return (await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/custom-fields',
    'POST', {name, kind}), 201)).id;
}

test('leaving done clears resolution with its own history and event field', async (t) => {
  const f = await issueFixture(t);
  const {statuses} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const done = statuses.find((s) => s.category === 'done')!;
  const working = statuses.find((s) => s.category === 'in_progress')!;
  await configure(f, (s) => {s.workflows[0]!.transitions.find((e) => e.to === done.id)!.resolution = 'duplicate';});
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Повторная заявка', statusId: done.id}), 201);
  assert.equal(issue.extensions?.resolution, 'duplicate');
  const reopened = await response<Issue>(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {statusId: working.id}), 200);
  assert.equal(reopened.resolvedAt, null);
  assert.equal(reopened.extensions?.resolution, undefined);
  const {rows} = await f.db.pool.query(
    "SELECT old_value,new_value FROM issue_history WHERE issue_id=$1 AND field='resolution' AND old_value IS NOT NULL ORDER BY created_at", [issue.id],
  );
  assert.deepEqual(rows, [{old_value: null, new_value: 'duplicate'}, {old_value: 'duplicate', new_value: null}]);
  const event = await f.db.pool.query("SELECT payload FROM outbox_events WHERE type='issue.updated' AND payload->>'issueId'=$1 ORDER BY position DESC LIMIT 1", [issue.id]);
  assert.deepEqual(event.rows[0]!.payload.fields.sort(), ['resolution','resolvedAt','statusId']);
});

test('transition-only role can submit configured core and custom fields, with ordinary edits still protected', async (t) => {
  const f = await issueFixture(t);
  const reason = await field(f, 'Основание решения', 'text');
  const privateField = await field(f, 'Оценка договора', 'number');
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Уточнить основание'}), 201);
  const {statuses} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const done = statuses.find((s) => s.category === 'done')!;
  await configure(f, (s) => {
    s.workflows[0]!.transitions.find((e) => e.to === done.id)!.screenFields = ['description','assigneeId',reason];
  });
  const url = '/issues/' + issue.key;
  const patch = (body: unknown) => f.request(f.viewer, url, 'PATCH', body);
  const body = {statusId: done.id, assigneeId: f.member.id, description: 'Принято с замечаниями', descriptionVersion: 1,
    extensions: {customFields: {[reason]: 'Получен ответ'}}};
  await rejected(await patch(body), 403, 'FORBIDDEN');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'role:viewer') WHERE action='issue.transition'");
  await rejected(await patch({...body, title: 'Без права редактирования'}), 403, 'FORBIDDEN');
  await rejected(await patch({...body, extensions: {customFields: {[reason]: 'Ответ', [privateField]: 40}}}), 403, 'FORBIDDEN');
  await rejected(await patch({assigneeId: f.member.id}), 403, 'FORBIDDEN');
  const saved = await response<Issue>(await patch(body), 200);
  assert.equal(saved.statusId, done.id);
  assert.equal(saved.descriptionVersion, 2);
  assert.equal(saved.description, body.description);
  assert.equal(saved.assigneeId, f.member.id);
  assert.deepEqual(saved.extensions?.customFields, {[reason]: 'Получен ответ'});
  await rejected(await patch({...body, descriptionVersion: 2}), 403, 'FORBIDDEN');
});

test('edit and transition write per-field history with readable users and matching field change events', async (t) => {
  const f = await issueFixture(t);
  const reviewer = await field(f, 'Согласующие', 'users');
  const reason = await field(f, 'Решение', 'text');
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Согласование маршрута'}), 201);
  const url = '/issues/' + issue.key;
  const {statuses} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const done = statuses.find((s) => s.category === 'done')!;
  await configure(f, (s) => {s.workflows[0]!.transitions.find((e) => e.to === done.id)!.screenFields = [reviewer,reason];});
  const values = (who: string, note: string) => ({extensions: {customFields: {[reviewer]: [who], [reason]: note}}});
  await response(await f.request(f.member, url, 'PATCH', values(f.member.id, 'Направлено')), 200);
  await response(await f.request(f.member, url, 'PATCH', {statusId: done.id, ...values(f.admin.id, 'Принято')}), 200);
  const {items} = await response<Page<IssueHistory>>(await f.request(f.viewer, url + '/history'), 200);
  const custom = items.filter((h) => h.field.startsWith('customFields'));
  assert.deepEqual(custom.map((h) => h.field).sort(), [reviewer,reviewer,reason,reason].map((id) => 'customFields.' + id).sort());
  assert.ok(custom.some((h) => h.display?.beforeText?.includes('Ведущий Карандашей') && h.display.afterText?.includes('Архивариус Декораций')));
  const {rows} = await f.db.pool.query("SELECT payload FROM outbox_events WHERE type='customfields.values.changed' AND payload->>'issueId'=$1 ORDER BY position", [issue.id]);
  assert.deepEqual(rows.map((r) => r.payload.fieldIds.sort()), [[reviewer,reason].sort(),[reviewer,reason].sort()]);
});

test('subtask completion validator holds read locks on all live subtasks until parent commit', async (t) => {
  const f = await issueFixture(t);
  const {statuses, types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const done = statuses.find((s) => s.category === 'done')!;
  await configure(f, (s) => {s.workflows[0]!.transitions.find((e) => e.to === done.id)!.subtasksDone = true;});
  const parent = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Закрыть весь заказ'}), 201);
  const children: Issue[] = [];
  for (const title of ['Проверить договор', 'Подтвердить оплату']) {
    children.push(await response<Issue>(await f.request(f.member, f.list, 'POST',
      {title, parentId: parent.id, typeId: types.find((s) => s.subtask)!.id, statusId: done.id}), 201));
  }
  const actor = {id: f.member.id, sysadmin: false, sessionId: randomUUID()};
  const lockChild = (id: string, nowait = false) => f.db.pool.query(
    'SELECT 1 FROM issues WHERE id=$1 FOR NO KEY UPDATE' + (nowait ? ' NOWAIT' : ''), [id],
  );
  const foreignKeyReader = await f.db.pool.connect();
  try {
    await foreignKeyReader.query('BEGIN');
    // Model a concurrent foreign-key check that can outlive the transition.
    await foreignKeyReader.query('SELECT 1 FROM issues WHERE id=ANY($1::uuid[]) FOR KEY SHARE', [children.map(child => child.id)]);
    await f.db.transaction(async () => {
      await f.app.get(Issues).update(actor, parent.key, {statusId: done.id});
      for (const child of children)
        await assert.rejects(lockChild(child.id, true), {code: '55P03'});
    });
    // Let other transactions finish within the pool's lock timeout once the parent commits.
    for (const child of children)
      assert.equal((await lockChild(child.id)).rowCount, 1);
  } finally {
    await foreignKeyReader.query('ROLLBACK');
    foreignKeyReader.release();
  }
});

test('option history retains option IDs, resolves renamed labels and preserves the saved name after deletion', async (t) => {
  const f = await issueFixture(t);
  const option = {id: randomUUID(), name: 'Северный склад'};
  const catalog = '/projects/' + f.main.id + '/custom-fields';
  const {id} = await response<{id: string}>(await f.request(f.admin, catalog, 'POST', {
    name: 'Площадка', kind: 'select', options: [option],
  }), 201);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Направить груз', extensions: {customFields: {[id]: option.id}},
  }), 201);
  const path = '/issues/' + issue.key + '/history';
  const history = async () => (await response<Page<IssueHistory>>(await f.request(f.viewer, path), 200)).items;
  const renamed = 'Центральный склад';
  await response(await f.request(f.admin, catalog + '/' + id, 'PATCH', {options: [{...option, name: renamed}]}), 200);
  const [entry] = await history();
  assert.ok(entry);
  assert.equal(JSON.parse(String(entry.after))[0].value, option.id);
  assert.equal(entry.display?.fieldName, 'Площадка');
  assert.equal(entry.display?.afterText, renamed);
  await response(await f.request(f.admin, catalog + '/' + id + '?confirm=true', 'DELETE'), 204);
  const deadline = Date.now() + 10000;
  while ((await f.db.pool.query('SELECT FROM customfield_definitions WHERE id=$1', [id])).rowCount) {
    assert.ok(Date.now() < deadline, 'field deletion transfer should complete');
    await delay(20);
  }
  const deleted = (await history()).find(row => row.id === entry.id);
  assert.ok(deleted);
  assert.equal(deleted.display?.fieldName, 'Площадка');
  assert.equal(deleted.display?.afterText, option.name);
});

test('legacy history keeps readable text when a cleared field later becomes a user selector', async (t) => {
  const f = await issueFixture(t);
  const id = await field(f, 'Координатор проекта', 'text');
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Сверить договор'}), 201);
  const name = 'Координатор проекта';
  const original = 'Отдел снабжения';
  const snapshot = JSON.stringify([{id, name, value: original}]);
  await f.db.pool.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
    VALUES($1,$2,'customFields','null',to_jsonb($3::text))`, [issue.id, f.member.id, snapshot]);
  await response(await f.request(f.admin, '/projects/' + f.main.id + '/custom-fields/' + id, 'PATCH', {kind: 'user'}), 200);
  const history = await response<Page<IssueHistory>>(await f.request(f.viewer, '/issues/' + issue.key + '/history'), 200);
  assert.equal(history.items[0]!.display?.fieldName, name);
  assert.equal(history.items[0]!.display?.afterText, original);
});

test('migration preserves names for legacy user history even after field deletion', async (t) => {
  const f = await issueFixture(t);
  const contact = await field(f, 'Ответственный', 'user');
  const reviewers = await field(f, 'Проверяющие', 'users');
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Архив поставок'}), 201);
  const snapshot = JSON.stringify([
    {id: contact, name: 'Ответственный', value: f.member.id},
    {id: reviewers, name: 'Проверяющие', value: [f.admin.id, f.viewer.id]},
  ]);
  await f.db.pool.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
    VALUES($1,$2,'customFields','null',to_jsonb($3::text))`, [issue.id, f.member.id, snapshot]);
  await f.db.pool.query("DELETE FROM taskcup_migrations WHERE name='0213_customfields_user_history.sql'");
  const {migrate} = await import('../src/migrate');
  await migrate(f.db.pool, undefined, {maintenance: true});
  const catalog = '/projects/' + f.main.id + '/custom-fields/';
  await response(await f.request(f.admin, catalog + contact, 'DELETE'), 204);
  await response(await f.request(f.admin, catalog + reviewers, 'DELETE'), 204);
  const history = await response<Page<IssueHistory>>(await f.request(f.viewer, '/issues/' + issue.key + '/history'), 200);
  assert.equal(history.items[0]!.display?.afterText, 'Ответственный — Ведущий Карандашей\nПроверяющие — Архивариус Декораций, Единый Переплётчик');
});
