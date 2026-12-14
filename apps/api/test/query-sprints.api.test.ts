import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {Board, Issue, IssueOptions, Sprint} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('sprint TQL matches inherited and completed memberships, observes security levels and suggests permitted sprints', async (t) => {
  const f = await issueFixture(t);
  const {rows: [board]} = await f.db.pool.query<{id: string; version: number}>(
    'SELECT id,version FROM boards WHERE project_id=$1', [f.main.id],
  );
  const path = '/boards/' + board!.id;
  const createSprint = async (name: string) =>
    response<Sprint>(await f.request(f.admin, path + '/sprints', 'POST', {name}), 201);
  const active = await createSprint('Приёмка «Север»');
  const closed = await createSprint('Завершение ' + 'проверки линий и переходов '.repeat(3).trim());
  const planned = await createSprint('План сортировки');
  const emptyPlan = await createSprint('Резервный спринт');
  const create = async (title: string, extra = {}) =>
    response<Issue>(await f.request(f.admin, f.list, 'POST', {title, ...extra}), 201);
  const root = await create('Настроить группировку отправлений');
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const child = await create('Сверить акты погрузки', {parentId: root.id, typeId: types.find(({subtask}) => subtask)!.id});
  const hidden = await create('Закрытая проверка ведомостей');
  const backlog = await create('Подготовить инструкцию для новой смены');
  const carried = await create('Устранить задержку учёта');
  const removed = await create('Перенести сверку печатных накладных');
  const plannedIssue = await create('Сопоставить сканеры и терминалы');
  const move = async (ids: string[], sprintId: string | null) =>
    response(await f.request(f.admin, path + '/move', 'POST', {version: board!.version, issueIds: ids, sprintId}), 200);
  await move([carried.id, removed.id], closed.id);
  await response(await f.request(f.admin, path + '/sprints/' + closed.id + '/start', 'POST'), 200);
  await move([removed.id], null);
  await response(await f.request(f.admin, path + '/sprints/' + closed.id + '/complete', 'POST', {nextSprintId: active.id}), 200);
  await move([root.id, hidden.id], active.id);
  await move([plannedIssue.id], planned.id);
  await response(await f.request(f.admin, path + '/sprints/' + active.id + '/start', 'POST'), 200);
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Закрытые ведомости', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + hidden.key + '/security', 'PUT', {levelId: level.id}), 204);

  const search = (q: string, actor = f.viewer) => f.request(actor, '/query/search?' + new URLSearchParams({q}));
  const keys = async (q: string, actor = f.viewer) => {
    const result = await response<{items: {key: string}[]; count: number}>(await search(q + ' ORDER BY key', actor), 200);
    assert.equal(result.count, result.items.length);
    return result.items.map(({key}) => key);
  };
  assert.deepEqual(await keys('sprint IN openSprints()'), [root.key, child.key, carried.key, plannedIssue.key]);
  assert.deepEqual(await keys('sprint IN (openSprints())', f.admin), [root.key, child.key, hidden.key, carried.key, plannedIssue.key]);
  assert.deepEqual(await keys('sprint IN futureSprints()'), [plannedIssue.key]);
  assert.deepEqual(await keys('sprint NOT IN futureSprints()'), [root.key, child.key, carried.key]);
  assert.deepEqual(await keys('sprint = ' + JSON.stringify(active.name.toLowerCase())), [root.key, child.key, carried.key]);
  assert.deepEqual(await keys('sprint = ' + JSON.stringify(closed.name)), [carried.key]);
  assert.deepEqual(await keys('sprint IN closedSprints()'), [carried.key]);
  assert.deepEqual(await keys('sprint IN ("' + planned.id + '", closedSprints())'), [carried.key, plannedIssue.key]);
  assert.deepEqual(await keys('sprint IS EMPTY'), [backlog.key, removed.key]);
  assert.deepEqual(await keys('sprint NOT IN openSprints()'), []);
  assert.deepEqual(await keys('sprint = ' + JSON.stringify(emptyPlan.name)), []);

  const suggestions = async (actor: typeof f.viewer, prefix: string) => response<{
    options: {value: string; label: string}[];
  }>(await f.request(actor, '/query/suggestions?' + new URLSearchParams({field: 'sprint', prefix})), 200);
  assert.deepEqual((await suggestions(f.viewer, 'рез')).options, [{value: emptyPlan.id, label: emptyPlan.name}]);
  assert.deepEqual((await suggestions(f.outsider, '')).options, []);
  for (const q of [
    'sprint IN openSprints("лишний аргумент")', 'sprint = closedSprints()',
    'sprint IN futureSprints("лишний аргумент")', 'sprint = futureSprints()',
    'sprint > "Приёмка"', 'sprint = "Несуществующая смена"', 'sprint = ' + randomUUID(),
  ]) await rejected(await search(q), 400, 'TQL_INVALID');
  await rejected(await search('sprint = ' + JSON.stringify(active.name), f.outsider), 400, 'TQL_INVALID');

  // The issue remains visible under this scheme, while its sprint is private to board viewers.
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['role:admin'] WHERE action='board.view'");
  assert.deepEqual(await keys('sprint IN openSprints()'), []);
  assert.deepEqual(await keys('sprint IN futureSprints()'), []);
  assert.deepEqual((await suggestions(f.viewer, '')).options, []);
  await rejected(await search('sprint = ' + JSON.stringify(active.name)), 400, 'TQL_INVALID');
  assert.deepEqual(await keys('sprint IN openSprints()', f.admin), [root.key, child.key, hidden.key, carried.key, plannedIssue.key]);
});

type Filter = {id: string; name: string; q: string};
type FilterBoard = Board & {quickFilters: Filter[]};
test('board settings persist versioned TQL quick filters and reject invalid or unauthorized changes', async (t) => {
  const f = await issueFixture(t);
  const {rows: [board]} = await f.db.pool.query<{id: string}>('SELECT id FROM boards WHERE project_id=$1', [f.main.id]);
  const path = '/boards/' + board!.id;
  const get = () => f.request(f.viewer, path).then((res) => response<FilterBoard>(res, 200));
  const old = await get();
  const update = (version: number, quickFilters?: unknown, actor = f.admin) =>
    f.request(actor, path, 'PATCH', {name: old.name, columns: old.columns, swimlanes: old.swimlanes, version, quickFilters});
  const label = 'Срочные поставки «Юг»';
  const q = 'labels IN ("погрузка", "брак упаковки") OR sprint IN openSprints()';
  await rejected(await update(old.version, [{name: label, q}], f.viewer), 403, 'FORBIDDEN');
  const saved = await response<FilterBoard>(await update(old.version, [{name: label, q}]), 200);
  const filter = saved.quickFilters[0]!;
  assert.deepEqual(filter, {id: filter.id, name: label, q});
  assert.equal((await get()).version, old.version + 1);
  assert.deepEqual((await get()).quickFilters, [filter]);

  await rejected(await update(old.version, []), 409, 'BOARD_VERSION_CONFLICT');
  await rejected(await update(saved.version, [{...filter, q: 'sprint IN (мусор,)'}]), 400, 'TQL_INVALID');
  await rejected(await update(saved.version, [{...filter, q: 'sprint = "Нет такого спринта"'}]), 400, 'TQL_INVALID');
  await rejected(await update(saved.version, [{...filter, id: randomUUID()}]), 404, 'NOT_FOUND');
  await rejected(await update(saved.version, [{name: label, q: '   '}]), 400, 'INVALID_INPUT');
  await rejected(await update(saved.version, [filter, {...filter, name: 'Дубль'}]), 400, 'INVALID_INPUT');
  await rejected(await update(saved.version, [filter, {name: label.toLowerCase(), q}]), 400, 'INVALID_INPUT');
  assert.equal((await get()).version, saved.version);
  assert.deepEqual((await get()).quickFilters, [filter]);

  const edited = {...filter, name: 'Спринты «Север»', q: 'sprint IS EMPTY'};
  const renamed = await response<FilterBoard>(await update(saved.version, [edited]), 200);
  assert.deepEqual(renamed.quickFilters, [edited]);
  const legacy = await response<FilterBoard>(await update(renamed.version), 200);
  assert.deepEqual(legacy.quickFilters, [edited]);
  const cleared = await response<FilterBoard>(await update(legacy.version, []), 200);
  assert.deepEqual(cleared.quickFilters, []);
});
