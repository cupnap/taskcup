import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue, IssueOptions, IssueTransition, WorkflowState} from '@taskcup/shared';
import {lockIssueConfiguration} from '../src/core/issue-configuration';
import {issueFixture, rejected, response} from './issues-fixture';

test('reusable workflow screens show ordered applicable tabs and enforce required values with transition-only access', async t => {
  const f = await issueFixture(t);
  const {statuses} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const done = statuses.find(status => status.category === 'done')!;
  const reason = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/custom-fields', 'POST', {
    name: 'Обоснование передачи', kind: 'text',
  }), 201);
  const privateProject = await f.project('PRIV', f.outsider);
  const outside = await response<{id: string}>(await f.request(f.outsider, '/projects/' + privateProject.id + '/custom-fields', 'POST', {
    name: 'Номер закрытой поставки', kind: 'text',
  }), 201);
  const tabs = [
    {id: randomUUID(), name: 'Подробности', fields: [reason.id, outside.id]},
    {id: randomUUID(), name: 'График', fields: ['dueDate']},
  ];
  const {rows: [screen]} = await f.db.pool.query<{id: string}>(
    'INSERT INTO issue_screens(name,tabs,required) VALUES($1,$2,$3) RETURNING id',
    ['Передача на проверку', JSON.stringify(tabs), [reason.id, outside.id]],
  );
  const workflow = '/projects/' + f.main.id + '/workflow';
  const {version, live} = await response<WorkflowState>(await f.request(f.admin, workflow), 200);
  const edge = live.workflows[0]!.transitions.find(candidate => candidate.to === done.id)!;
  edge.screenId = randomUUID();
  await rejected(await f.request(f.admin, workflow + '/draft', 'PUT', {version, scheme: live}), 400, 'INVALID_INPUT');
  edge.screenId = screen!.id;
  const saved = await response<WorkflowState>(await f.request(f.admin, workflow + '/draft', 'PUT', {version, scheme: live}), 200);
  await response(await f.request(f.admin, workflow + '/publish', 'POST', {version: saved.version}), 200);

  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Подтвердить накладную'}), 201);
  const path = '/issues/' + issue.key;
  await rejected(await f.request(f.outsider, path + '/transitions'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, path, 'PATCH', {statusId: done.id}), 403, 'FORBIDDEN');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'role:viewer') WHERE action='issue.transition'");
  const choices = await response<IssueTransition[]>(await f.request(f.viewer, path + '/transitions'), 200);
  assert.deepEqual(choices.find(item => item.id === done.id)?.screen, {
    id: screen!.id, name: 'Передача на проверку', tabs: [{...tabs[0]!, fields: [reason.id]}, tabs[1]],
    fields: [reason.id, 'dueDate'], required: [reason.id],
  });
  await rejected(await f.request(f.viewer, path, 'PATCH', {statusId: done.id, dueDate: '2027-04-12'}),
    422, 'WORKFLOW_REQUIRED_FIELD');
  await rejected(await f.request(f.member, path, 'PATCH', {statusId: done.id, title: 'Изменение с неверного экрана'}),
    400, 'SCREEN_FIELD_UNAVAILABLE');
  const completed = await response<Issue>(await f.request(f.viewer, path, 'PATCH', {
    statusId: done.id,
    dueDate: '2027-04-12',
    extensions: {customFields: {[reason.id]: 'Оригинал накладной получен'}},
  }), 200);
  assert.equal(completed.statusId, done.id);
  assert.equal(completed.dueDate, '2027-04-12');
  assert.deepEqual(completed.extensions?.customFields, {[reason.id]: 'Оригинал накладной получен'});
});

test('concurrent pin writes across two issues of the same project retain one winner', async t => {
  const f = await issueFixture(t);
  const first = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Осмотр терминала'}), 201);
  const second = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Погрузка на складе'}), 201);
  const update = (issue: Issue, field: string) => f.request(f.viewer, '/issues/' + issue.key + '/screens/pins', 'PUT', {
    version: 0, fields: [field],
  });
  const results = await Promise.all([update(first, 'dueDate'), update(second, 'labels')]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const winner = await response<{fields: string[]; version: number}>(results.find(result => result.status === 200)!, 200);
  assert.equal(winner.version, 1);
  for (const issue of [first, second]) {
    const view = await response<{pins: string[]}>(await f.request(f.viewer, '/issues/' + issue.key + '/screens'), 200);
    assert.deepEqual(view.pins, winner.fields);
  }
});

test('an edit admitted before a screen change and token revocation rechecks both before writing', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Сохранить накладную', description: 'Исходные сведения',
  }), 201);
  const token = await response<{id: string; secret: string}>(await f.request(f.member, '/profile/tokens', 'POST', {
    name: 'Интеграция склада', scopes: ['write'],
  }), 201);
  const tab = {id: randomUUID(), name: 'Поля заявки', fields: ['title', 'description']};
  const screen = await response<{id: string}>(await f.request(f.admin, '/admin/screens/screens', 'POST', {
    name: 'Экран накладной', description: '', tabs: [tab], required: [],
  }), 201);
  const ops = await response<{id: string}>(await f.request(f.admin, '/admin/screens/screen-schemes', 'POST', {
    name: 'Поля накладной', description: '', defaultScreenId: screen.id,
  }), 201);
  const types = await response<{id: string}>(await f.request(f.admin, '/admin/screens/type-screen-schemes', 'POST', {
    name: 'Виды накладных', description: '', defaultSchemeId: ops.id, mappings: [],
  }), 201);
  await response(await f.request(f.admin, '/projects/' + f.main.id + '/screens/scheme', 'PUT', {
    schemeId: types.id, version: 0,
  }), 200);
  const path = '/issues/' + issue.key;
  const pending = await f.db.transaction(async ({client}) => {
    await lockIssueConfiguration(client, 'write');
    const cookie = f.request(f.member, path, 'PATCH', {description: 'Новые сведения', descriptionVersion: 1});
    const bearer = fetch(f.base + path, {
      method: 'PATCH', headers: {authorization: 'Bearer ' + token.secret, 'content-type': 'application/json'},
      body: JSON.stringify({title: 'Новый номер накладной'}),
    });
    let waiting = 0;
    for (let attempt = 0; attempt < 80; attempt++) {
      const {rows: [locks]} = await client.query<{waiting: number}>(
        `SELECT count(*)::int AS waiting FROM pg_locks
         WHERE locktype='advisory' AND classid=0 AND objid=8351961 AND NOT granted
         AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`,
      );
      waiting = locks!.waiting;
      if (waiting === 2) break;
      await delay(25);
    }
    await client.query('UPDATE issue_screens SET tabs=$2,version=version+1 WHERE id=$1',
      [screen.id, JSON.stringify([{...tab, fields: ['title']}])]);
    await client.query('UPDATE api_tokens SET revoked_at=clock_timestamp() WHERE id=$1', [token.id]);
    return {cookie, bearer, waiting};
  });
  const [cookie, bearer] = await Promise.all([pending.cookie, pending.bearer]);
  assert.equal(pending.waiting, 2);
  await rejected(cookie, 400, 'SCREEN_FIELD_UNAVAILABLE');
  await rejected(bearer, 401, 'UNAUTHENTICATED');
  const unchanged = await response<Issue>(await f.request(f.member, path), 200);
  assert.equal(unchanged.title, issue.title);
  assert.equal(unchanged.description, issue.description);
});
