import assert from 'node:assert/strict';
import test from 'node:test';
import type {Board, BoardInlineIssueResult, BoardIssue, Issue, IssueListItem, IssueSummary, Page, Sprint} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('concurrent edits from one issue version keep the winner and reject the other as stale', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Подготовить опись оборудования'}), 201);
  const path = '/issues/' + issue.key;
  const opened = await response<Issue>(await f.request(f.member, path), 200);
  const expected = {projectId: f.main.id, version: opened.version};
  const edit = (user: typeof f.admin, title: string, read = expected) => f.request(user, path, 'PATCH', {title, expected: read});
  const edits = await Promise.all([edit(f.admin, 'Опись проверил диспетчер'), edit(f.member, 'Опись проверил кладовщик')]);
  assert.deepEqual(edits.map(result => result.status).sort(), [200, 409]);
  const winner = await response<Issue>(edits.find(result => result.status === 200)!, 200);
  const stale = await response<{error: {code: string; message: string}}>(edits.find(result => result.status === 409)!, 409);
  assert.equal(stale.error.code, 'ISSUE_EDIT_STALE');
  assert.notEqual(winner.version, opened.version);
  assert.equal((await response<Issue>(await f.request(f.member, path), 200)).title, winner.title);
  await rejected(await edit(f.viewer, 'Запись наблюдателя'), 403, 'FORBIDDEN');
  const flagged = await response<Issue>(await f.request(f.member, path), 200);
  await response(await f.request(f.admin, path + '/flag', 'PUT', {}), 200);
  const afterFlag = await f.request(f.member, path, 'PATCH', {title: 'Опись после флага', expected: {projectId: f.main.id, version: flagged.version}});
  assert.deepEqual(await response(afterFlag, 409), stale, 'every stale edit returns the same code and message');
  for (const version of [['invalid'], 'invalid', '', null])
    await rejected(await f.request(f.member, path, 'PATCH', {title: 'Опись', expected: {projectId: f.main.id, version}}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, path, 'PATCH', {title: 'Опись', editRevision: '1'}), 400, 'INVALID_INPUT');
});

test('concurrent list rank moves reject the stale original rank and preserve unique ranks', async t => {
  const f = await issueFixture(t);
  const issues: Issue[] = [];
  for (const title of ['Проверить реестр', 'Закрыть накладную', 'Подписать опись'])
    issues.push(await response<Issue>(await f.request(f.admin, f.list, 'POST', {title}), 201));
  const [moving, before, after] = issues as [Issue, Issue, Issue];
  const rank = '/projects/' + f.main.id + '/issue-rank';
  const expectedRank = moving.number.toString(16).padStart(8, '0') + '0000000000000000';
  const input = {issueId: moving.id, expectedRank};
  const edits = await Promise.all([
    f.request(f.admin, rank, 'POST', {...input, beforeId: before.id}),
    f.request(f.member, rank, 'POST', {...input, afterId: after.id}),
  ]);
  assert.deepEqual(edits.map(result => result.status).sort(), [204, 409]);
  await rejected(edits.find(result => result.status === 409)!, 409, 'ISSUE_RANK_STALE');
  const {items} = await response<Page<IssueListItem>>(await f.request(f.viewer,
    f.list + '?sort=rank&direction=asc&extensionFields=rank'), 200);
  const order = edits[0]!.status === 204 ? [moving, before, after] : [before, after, moving];
  assert.deepEqual(items.map(item => item.id), order.map(issue => issue.id));
  assert.equal(new Set(items.map(item => item.extensions?.rank ??
    item.number.toString(16).padStart(8, '0') + '0000000000000000')).size, 3);
});

test('list rank and hierarchy retain pre-existing order and respect hidden anchors and children', async t => {
  const f = await issueFixture(t);
  const base = '/projects/' + f.main.id;
  const create = async (title: string, parentId?: string) =>
    response<Issue>(await f.request(f.admin, f.list, 'POST', {title, parentId}), 201);
  const first = await create('Подготовить опись холодного склада');
  const second = await create('Подтвердить номера пломб');
  const third = await create('Сверить долгосрочные маршруты');
  const list = async (query: string) =>
    (await response<Page<IssueListItem>>(await f.request(f.viewer, f.list + '?' + query), 200)).items;
  assert.deepEqual((await list('sort=rank&direction=asc')).map(item => item.id), [first.id, second.id, third.id]);
  const rank = base + '/issue-rank';
  const move = {issueId: third.id, beforeId: first.id, expectedRank: '000000030000000000000000'};
  await rejected(await f.request(f.viewer, rank, 'POST', move), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, rank, 'POST', move), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, rank, 'POST', {...move, issueId: 'broken'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, rank, 'POST', {...move, expectedRank: 'broken'}), 400, 'INVALID_INPUT');
  await response(await f.request(f.member, rank, 'POST', move), 204);
  assert.deepEqual((await list('sort=rank&direction=asc')).map(item => item.id), [third.id, first.id, second.id]);
  assert.equal((await list('sort=rank&direction=asc&extensionFields='))[0]?.extensions, undefined);
  assert.equal(typeof (await list('sort=rank&direction=asc&extensionFields=rank'))[0]?.extensions?.rank, 'string');
  await rejected(await f.request(f.viewer, f.list + '?extensionFields=rank,%20invalid'), 400, 'INVALID_INPUT');
  const tql = '/query/search?' + new URLSearchParams({q: 'project = SHIP ORDER BY rank ASC'});
  assert.deepEqual((await response<Page<IssueSummary>>(await f.request(f.viewer, tql), 200)).items.map(item => item.id),
    [third.id, first.id, second.id]);

  const level = await response<{id: string}>(await f.request(f.admin, base + '/permission-levels', 'POST', {
    name: 'Разгрузка с ограниченным доступом', principals: ['role:admin'],
  }), 201);
  const options = await response<{types: {id: string; subtask: boolean; epic: boolean}[]}>(await f.request(f.admin, f.options), 200);
  const subtask = async (title: string, parentId: string) => response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title, parentId, typeId: options.types.find(type => type.subtask)!.id,
  }), 201);
  const child = await subtask('Осмотреть измеритель влажности', first.id);
  const other = await subtask('Заменить комплект датчиков', second.id);
  await response(await f.request(f.admin, '/issues/' + second.key + '/security', 'PUT', {levelId: level.id}), 204);
  const visibleRoot = await list('hierarchy=roots');
  assert.ok(visibleRoot.some(item => item.id === first.id && item.hasChildren));
  assert.ok(!visibleRoot.some(item => [child.id, other.id, second.id].includes(item.id)));
  assert.deepEqual((await list('parentId=' + first.id)).map(item => item.id), [child.id]);
  const hidden = await f.request(f.viewer, f.list + '?parentId=' + second.id);
  const missing = await f.request(f.viewer, f.list + '?parentId=0888829f-bacc-4492-809a-a54dfc744410');
  assert.equal(hidden.status, 404);
  assert.equal(await hidden.text(), await missing.text());
  await rejected(await f.request(f.member, rank, 'POST', {...move, beforeId: second.id}), 404, 'NOT_FOUND');
  const epic = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title:'План летней ревизии', typeId:options.types.find(type => type.epic)!.id,
  }), 201);
  const branch = await create('Провести ревизию холодильников', epic.id);
  const leaf = await subtask('Проверить паспорт компрессора', branch.id);
  const groupQuery = 'epics=true&ids=' + leaf.id;
  assert.equal((await list(groupQuery))[0]?.epic?.id, epic.id);
  await response(await f.request(f.admin, '/issues/' + epic.key + '/security', 'PUT', {levelId: level.id}), 204);
  const [visibleLeaf] = await list(groupQuery);
  assert.equal(visibleLeaf?.id, leaf.id);
  assert.equal(visibleLeaf.epic, undefined);
});

test('inline board creation is atomic with column and sprint placement', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/boards';
  const kanban = await response<Board>(await f.request(f.admin, path, 'POST', {name: 'Хранение', kind: 'kanban'}), 201);
  const working = kanban.columns[1]!;
  const route = '/boards/' + kanban.id + '/issues';
  const params = {title: 'Протестировать оборудование', version: kanban.version, columnId: working.id};
  await rejected(await f.request(f.viewer, route, 'POST', params), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, route, 'POST', params), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, route, 'POST', {...params, columnId: 'oops'}), 400, 'INVALID_INPUT');
  const created = await response<Issue>(await f.request(f.member, route, 'POST', params), 201);
  assert.ok(working.statusIds.includes(created.statusId));
  const visible = await response<Page<BoardIssue>>(await f.request(f.viewer, '/boards/' + kanban.id + '/cards?columnId=' + working.id), 200);
  assert.deepEqual(visible.items.map(card => card.id), [created.id]);
  const scrum = await response<Board>(await f.request(f.admin, path, 'POST', {name: 'Поставки', kind: 'scrum'}), 201);
  const scrumPath = '/boards/' + scrum.id;
  const sprint = await response<Sprint>(await f.request(f.admin, scrumPath + '/sprints', 'POST', {name: 'Спринт маршрутизации'}), 201);
  const input = {title: 'Проверить маршрут', version: scrum.version, sprintId: sprint.id};
  const planned = await response<Issue>(await f.request(f.member, scrumPath + '/issues', 'POST', input), 201);
  assert.equal(planned.extensions?.sprint, sprint.id);
  await response(await f.request(f.admin, scrumPath + '/sprints/' + sprint.id, 'DELETE'), 204);
  await rejected(await f.request(f.member, scrumPath + '/issues', 'POST', {...input, title: 'Откатить создание'}), 404, 'NOT_FOUND');
  const {items} = await response<Page<IssueSummary>>(await f.request(f.admin, f.list + '?q=' + encodeURIComponent('Откатить создание')), 200);
  assert.equal(items.length, 0);
});

test('inline board creation reports saved filter exclusion', async t => {
  const f = await issueFixture(t);
  const filter = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Обязательная калибровка', q: 'project = SHIP AND labels = "калибровка"', share: {kind:'private'},
  }), 201);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Контроль приборов', kind:'kanban', filterId:filter.id,
  }), 201);
  const path = '/boards/' + board.id;
  const issue = (title: string, labels?: string[]) => f.request(f.admin, path + '/issues', 'POST', {
    title, labels, version:board.version,
  });
  const excluded = await response<BoardInlineIssueResult>(await issue('Проверить целостность корпуса'), 201);
  assert.equal(excluded.outsideBoard, true);
  const included = await response<BoardInlineIssueResult>(await issue('Проверить термометр', ['калибровка']), 201);
  assert.equal(included.outsideBoard, undefined);
  await response(await f.request(f.admin, '/issues/' + excluded.key), 200);
  const {items} = await response<Page<BoardIssue>>(await f.request(f.admin, path + '/cards'), 200);
  assert.deepEqual(items.map(item => item.key), [included.key]);
});
