import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Board, CustomFieldDefinition, Issue, QuerySavedFilter, Sprint } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

test('search and CSV project the same selected columns in TQL order and respect sprint visibility', async (t) => {
  const f = await issueFixture(t);
  const fields = '/projects/' + f.main.id + '/custom-fields';
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
    name: 'Акт приёмки', kind: 'select', options: ['Принят, есть замечания'],
  }), 201);
  const column = 'cf[' + field.id + ']';
  const older = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Приёмка комплектующих для северного склада',
    assigneeId: f.member.id, dueDate: '2027-04-23',
    extensions: { customFields: { [field.id]: field.options[0]!.id } },
  }), 201);
  const newer = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Инвентаризация ' + 'региональных складов '.repeat(8).trim(),
  }), 201);
  const { rows: [board] } = await f.db.pool.query<Board>("SELECT id,version FROM boards WHERE project_id=$1 AND kind='scrum'", [f.main.id]);
  const boardPath = '/boards/' + board!.id;
  const sprint = await response<Sprint>(await f.request(f.admin, boardPath + '/sprints', 'POST', {
    name: 'Приёмка Север',
  }), 201);
  await response(await f.request(f.admin, boardPath + '/move', 'POST', {
    issueIds: [older.id], version: board!.version, sprintId: sprint.id,
  }), 200);
  const columns = ['sprint', 'key', 'type', 'title', 'status', 'assignee', 'priority', 'updatedAt', 'dueDate', column];
  const params = new URLSearchParams({ q: 'ORDER BY sprint ASC, key DESC', columns: columns.join(',') });
  type Result = { count: number; nextCursor: string | null; items: {key:string; values: Record<string, unknown>}[] };
  const search = (input: URLSearchParams) => f.request(f.viewer, '/query/search?' + input);
  const result = await response<Result>(await search(params), 200);
  assert.equal(result.count, 2);
  assert.deepEqual(result.items.map(({key}) => key), [older.key, newer.key]);
  const [first, last] = result.items;
  assert.deepEqual(Object.keys(first!.values).sort(), columns.slice().sort());
  assert.equal(first!.values.assignee, 'Ведущий Карандашей');
  assert.equal(first!.values.dueDate, '2027-04-23');
  assert.equal(first!.values[column], field.options[0]!.name);
  assert.equal(first!.values.sprint, sprint.name);
  assert.equal(last!.values.sprint, null);
  assert.equal(last!.values[column], null);
  params.set('limit','1');
  const page = await response<Result>(await search(params), 200);
  assert.equal(page.count, 2);
  params.set('cursor', page.nextCursor!);
  const next = await response<Result>(await search(params), 200);
  assert.deepEqual(next.items.map(({key}) => key), [newer.key]);

  const csvParams = new URLSearchParams({q: params.get('q')!, columns: columns.join(',')});
  const download = () => f.request(f.viewer, '/query/export?' + csvParams);
  const exported = await download();
  assert.equal(exported.status, 200);
  const csv = (await exported.text()).split('\r\n');
  assert.equal(csv[0], 'Спринт,Ключ задачи,Тип,Название,Статус,Исполнитель,Приоритет,Дата обновления,Срок,Акт приёмки');
  assert.ok(csv[1]!.startsWith(sprint.name + ',' + older.key));
  assert.match(csv[1]!, /"Принят, есть замечания"$/u);
  assert.ok(csv[2]!.startsWith(',' + newer.key));

  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['role:admin'] WHERE action='board.view'");
  const hidden = await response<Result>(await search(csvParams), 200);
  assert.deepEqual(hidden.items.map(({key, values}) => [key, values.sprint]), [[newer.key, null], [older.key, null]]);
  assert.doesNotMatch(await (await download()).text(), /Приёмка Север/u);
  for (const endpoint of ['search', 'export']) {
    const get = (cols: string) => f.request(f.viewer, '/query/' + endpoint + '?' + new URLSearchParams({columns: cols}));
    await rejected(await get('ключ;мусор'), 400, 'INVALID_INPUT');
    await rejected(await get('key,key'), 400, 'INVALID_INPUT');
    await rejected(await get('cf[' + randomUUID() + ']'), 404, 'NOT_FOUND');
  }
});

test('saved filters preserve ordered columns for readers and reject unauthorized or malformed updates', async (t) => {
  const f = await issueFixture(t);
  const path = '/query/filters';
  const create = {name: 'Реестр осенних поставок', q: 'project = SHIP', share: {kind: 'all'}};
  const legacy = await response<QuerySavedFilter>(await f.request(f.admin, path, 'POST', create), 201);
  assert.deepEqual(legacy.columns, ['key', 'title']);
  const columns = ['dueDate', 'title', 'assignee', 'status'];
  const saved = await response<QuerySavedFilter>(await f.request(f.admin, path, 'POST', {...create, columns}), 201);
  const url = path + '/' + saved.id;
  assert.deepEqual(saved.columns, columns);
  assert.deepEqual((await response<QuerySavedFilter>(await f.request(f.viewer, url), 200)).columns, columns);
  await rejected(await f.request(f.viewer, url, 'PATCH', {columns: ['key']}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, url, 'PATCH', {columns: []}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, url, 'PATCH', {columns: ['key', 'key']}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, path + '/' + randomUUID(), 'PATCH', {columns: ['key']}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, url, 'PATCH', {columns: ['cf[' + randomUUID() + ']']}), 404, 'NOT_FOUND');
  assert.deepEqual((await response<QuerySavedFilter>(await f.request(f.viewer, url, 'PATCH', {favorite: true}), 200)).columns, columns);
  assert.deepEqual((await response<QuerySavedFilter>(await f.request(f.admin, url, 'PATCH', {columns: ['key']}), 200)).columns, ['key']);
});
