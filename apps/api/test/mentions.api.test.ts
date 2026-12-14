import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Issue, IssueComment, IssuePerson, Page } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

const token = (userId: string) => '@[' + userId + ']';

test('mention suggestions page only people who can read this issue and resolve current names', async (t) => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Возврат на сортировочный склад', description: 'Позвать ' + token(f.member.id),
  }), 201);
  const path = '/issues/' + issue.key + '/mentions';
  const all = await response<Page<IssuePerson>>(await f.request(f.viewer, path + '?limit=2'), 200);
  assert.equal(all.items.length, 2);
  assert.ok(all.nextCursor);
  const next = await response<Page<IssuePerson>>(await f.request(f.viewer, path + '?limit=2&cursor=' + all.nextCursor), 200);
  assert.equal(next.nextCursor, null);
  assert.deepEqual(new Set([...all.items, ...next.items].map(({id}) => id)), new Set([f.admin.id, f.member.id, f.viewer.id]));
  await f.db.pool.query("UPDATE users SET name='Ведущий Карандашей-Ручек' WHERE id=$1", [f.member.id]);
  const updated = await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200);
  assert.deepEqual(updated.mentions, [{id: f.member.id, name: 'Ведущий Карандашей-Ручек'}]);
  const search = await response<Page<IssuePerson>>(await f.request(f.admin, path + '?q=' + encodeURIComponent('карандашей-руч')), 200);
  assert.deepEqual(search.items, [{id: f.member.id, name: 'Ведущий Карандашей-Ручек'}]);
  const resolve = () => f.request(f.admin, path + '/resolve', 'POST', {ids: [f.member.id, f.viewer.id, f.outsider.id, randomUUID()]});
  assert.deepEqual((await response<{items: IssuePerson[]}>(await resolve(), 200)).items.map(({id}) => id), [f.member.id, f.viewer.id]);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.viewer.id]);
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + issue.projectId + '/permission-levels', 'POST', {
    name: 'Внутренняя логистика', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + issue.key + '/security', 'PUT', {levelId: level.id}), 204);
  assert.deepEqual((await response<Page<IssuePerson>>(await f.request(f.admin, path), 200)).items, [
    {id: f.admin.id, name: 'Архивариус Декораций'},
  ]);
  assert.deepEqual(await response(await resolve(), 200), {items: []});
  await rejected(await f.request(f.member, path), 404, 'NOT_FOUND');
  await rejected(await f.request(f.outsider, path), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, path + '?q=%00'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, path + '/resolve', 'POST', {ids: ['не ID']}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, '/issues/SHIP-999999/mentions'), 404, 'NOT_FOUND');
});

test('draft mentions use prospective issue visibility and the subtask inherits security', async (t) => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/issue-mentions';
  const regular = await response<Page<IssuePerson>>(await f.request(f.admin, path), 200);
  assert.deepEqual(new Set(regular.items.map(({id}) => id)), new Set([f.admin.id, f.member.id, f.viewer.id]));
  const parent = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Потребность в ключах терминала'}), 201);
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Резервный график', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + parent.key + '/security', 'PUT', {levelId: level.id}), 204);
  const subtask = await response<Page<IssuePerson>>(await f.request(f.admin, path + '?parentId=' + parent.id), 200);
  assert.deepEqual(subtask.items.map(({id}) => id), [f.admin.id]);
  const resolved = await response<{items: IssuePerson[]}>(await f.request(f.admin, path + '/resolve', 'POST', {
    parentId: parent.id, ids: [f.admin.id, f.member.id],
  }), 200);
  assert.deepEqual(resolved.items.map(({id}) => id), [f.admin.id]);
  await rejected(await f.request(f.member, path + '?parentId=' + parent.id), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, path), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, path + '?parentId=' + randomUUID()), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, path + '?parentId=нет'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, path + '/resolve', 'POST', {ids: [f.admin.id], unknown: true}), 400, 'INVALID_INPUT');
});

test('mention events include new markdown text mentions only, excluding code, links and escaped text', async (t) => {
  const f = await issueFixture(t);
  const {admin, member, viewer, outsider} = f;
  const first = '# План смены\n\n- Согласовать с **' + token(member.id) + '** и снова ' + token(member.id) +
    '\n- Код: `' + token(viewer.id) + '`\n- [Адрес ' + token(outsider.id) + '](https://example.test)\n\n' +
    'Пример из журнала:\n\n    ' + token(admin.id) + '\n\n> ~~~\n> ' + token(outsider.id) + '\n> ~~~\n\n' +
    'Пример синтаксиса \\' + token(viewer.id) + ', строка с идентификатором &commat;[' + admin.id + '].';
  const issue = await response<Issue>(await f.request(admin, f.list, 'POST', {title: 'Резервный маршрут', description: first}), 201);
  const path = '/issues/' + issue.key;
  await response(await f.request(admin, path, 'PATCH', {
    description: first + '\n\n' + token(viewer.id), descriptionVersion: issue.descriptionVersion,
  }), 200);
  const comment = await response<IssueComment>(await f.request(admin, path + '/comments', 'POST', {
    body: 'Нужно согласовать с ' + token(member.id) + '\n\n```text\n' + token(admin.id) + '\n```',
  }), 201);
  await response(await f.request(admin, path + '/comments/' + comment.id, 'PATCH', {
    body: 'Позвать ' + token(member.id) + ' и ' + token(viewer.id), version: comment.version,
  }), 200);
  const {rows} = await f.db.pool.query<{type: string; ids: string[]}>(
    `SELECT type,payload->'mentionIds' AS ids FROM outbox_events
     WHERE payload->>'issueId'=$1 AND type IN ('issue.created','issue.updated','issue.commented','issue.comment.edited')
     ORDER BY position`, [issue.id],
  );
  assert.deepEqual(rows, [
    {type: 'issue.created', ids: [member.id]},
    {type: 'issue.updated', ids: [viewer.id]},
    {type: 'issue.commented', ids: [member.id]},
    {type: 'issue.comment.edited', ids: [viewer.id]},
  ]);
});

test('deeply nested valid markdown creates and reads mentions within the description limit', async (t) => {
  const f = await issueFixture(t);
  const description = '> '.repeat(5000) + token(f.member.id);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Повторяющиеся цитаты из передаточных ведомостей', description,
  }), 201);
  const saved = await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200);
  assert.equal(saved.description, description);
  assert.deepEqual(saved.mentions, [{id: f.member.id, name: 'Ведущий Карандашей'}]);
});

test('comments can be opened by ID by issue readers and are scoped to their own issue', async (t) => {
  const f = await issueFixture(t);
  const create = () => f.request(f.admin, f.list, 'POST', {title: 'Резервный пункт приёмки'}).then((res) => response<Issue>(res, 201));
  const issue = await create();
  const other = await create();
  const path = '/issues/' + issue.key + '/comments';
  const comment = await response<IssueComment>(await f.request(f.admin, path, 'POST', {
    body: 'Будем у пункта в восемь утра.',
  }), 201);
  assert.deepEqual(await response(await f.request(f.viewer, path + '/' + comment.id), 200), comment);
  await rejected(await f.request(f.outsider, path + '/' + comment.id), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, '/issues/' + other.key + '/comments/' + comment.id), 404, 'NOT_FOUND');
  const {error} = await response<{error: {code: string; message: string}}>(
    await f.request(f.viewer, path + '/' + randomUUID()), 404,
  );
  assert.deepEqual({code: error.code, message: error.message}, {code: 'NOT_FOUND', message: 'Комментарий не найден'});
  await rejected(await f.request(f.viewer, path + '/нет'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, path + '/' + comment.id + '?unused=true'), 400, 'INVALID_INPUT');
});

test('saved mentions retain names when users leave the project or deactivate their account', async (t) => {
  const f = await issueFixture(t);
  const text = 'Согласовать выдачу с ' + token(f.member.id) + ' и ' + token(f.viewer.id);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Резервная выдача после смены', description: text,
  }), 201);
  const path = '/issues/' + issue.key;
  const comment = await response<IssueComment>(await f.request(f.admin, path + '/comments', 'POST', {body: text}), 201);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.member.id]);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [f.main.id, f.viewer.id]);
  const names = [{id: f.member.id, name: 'Ведущий Карандашей'}, {id: f.viewer.id, name: 'Единый Переплётчик'}];
  assert.deepEqual((await response<Issue>(await f.request(f.admin, path), 200)).mentions, names);
  assert.deepEqual((await response<IssueComment>(await f.request(f.admin, path + '/comments/' + comment.id), 200)).mentions, names);
  assert.deepEqual(await response(await f.request(f.admin, path + '/mentions/resolve', 'POST', {
    ids: [f.member.id, f.viewer.id],
  }), 200), {items: []});
  await rejected(await f.request(f.outsider, path + '/comments/' + comment.id), 404, 'NOT_FOUND');
});
