import assert from 'node:assert/strict';
import test from 'node:test';
import type {Board, Issue, IssueListItem, IssueOptions, Page, Sprint} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

type Group = {id: string; name: string};
type GroupedIssue = IssueListItem & {groupValues?: Group[]};

test('list grouping reads names for the selected page, all memberships and only visible groups', async t => {
  const f = await issueFixture(t);
  const base = '/projects/' + f.main.id;
  const create = async <T>(path: string, data: object) => response<T>(await f.request(f.admin, path, 'POST', data), 201);
  const component = await create<Group>(base + '/components', {name: 'Лаборатория'});
  const otherComponent = await create<Group>(base + '/components', {name: 'Склад'});
  const fix = await create<Group>(base + '/versions', {name: 'Поверка 27.1'});
  const otherFix = await create<Group>(base + '/versions', {name: 'Установка 27.2'});
  const affected = await create<Group>(base + '/versions', {name: 'Старая площадка'});
  const board = await create<Board>(base + '/boards', {kind: 'scrum', name: 'План работ по поверке'});
  const sprint = await create<Sprint>('/boards/' + board.id + '/sprints', {name: 'Осмотр, неделя 3'});
  const issue = await create<Issue>('/boards/' + board.id + '/issues', {
    title: 'Проверить журнал поверки', labels: ['лаборатория', 'склад'],
    sprintId: sprint.id, version: board.version, assigneeId: f.member.id,
    extensions: {components: [component.id, otherComponent.id], fixVersions: [fix.id, otherFix.id], affectedVersions: [affected.id]},
  });
  const options = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const subtask = await create<Issue>(f.list, {
    title: 'Сверить номера двух датчиков', parentId: issue.id, typeId: options.types.find(type => type.subtask)!.id,
  });
  const epic = await create<Issue>(f.list, {title: 'План замены счётчиков', typeId: options.types.find(type => type.epic)!.id});
  const child = await create<Issue>(f.list, {title: 'Закрепить новый счётчик', parentId: epic.id});
  const list = async (groupBy: string, id = issue.id) => {
    const res = await f.request(f.viewer, f.list + '?' + new URLSearchParams({groupBy, ids: id, extensionFields: ''}));
    const result = await response<Page<GroupedIssue>>(res, 200);
    assert.equal(result.items.length, 1);
    return result.items[0]!;
  };
  // Core and extension fields use the same projection. Multi-valued fields
  // carry every group, with the value's stable identifier and visible name.
  const pick = ({id, name}: Group) => ({id, name});
  for (const [groupBy, expected] of [
    ['sprint', [pick(sprint)]], ['component', [pick(component), pick(otherComponent)]],
    ['version', [pick(fix), pick(otherFix)]], ['affectedVersion', [pick(affected)]],
    ['assignee', [pick(issue.assignee!)]], ['status', [pick(issue.status)]],
    ['priority', [pick(issue.priority)]], ['type', [pick(issue.type)]],
    ['labels', issue.labels.map(name => ({id: name, name}))],
  ] as const) {
    const actual = (await list(groupBy)).groupValues;
    assert.deepEqual(new Set(actual), new Set(expected), groupBy);
  }
  for (const groupBy of ['parent', 'epic'])
    assert.deepEqual((await list(groupBy, child.id)).groupValues, [{id: epic.id, name: epic.title}]);
  assert.deepEqual((await list('sprint', subtask.id)).groupValues, [pick(sprint)]);
  const nextSprint = await create<Sprint>('/boards/' + board.id + '/sprints', {name: 'Установка, неделя 4'});
  await response(await f.request(f.admin, '/boards/' + board.id + '/sprints/' + sprint.id + '/start', 'POST'), 200);
  await response(await f.request(f.admin, '/boards/' + board.id + '/sprints/' + sprint.id + '/complete', 'POST',
    {nextSprintId: nextSprint.id}), 200);
  for (const id of [issue.id, subtask.id]) {
    const groups = (await list('sprint', id)).groupValues;
    assert.deepEqual(new Set(groups), new Set([pick(sprint), pick(nextSprint)]), 'retain the completed sprint after carrying work over');
  }
  const filter = await create<{id: string}>('/query/filters', {
    name: 'Личные рабочие записи', q: 'project = SHIP', share: {kind: 'private'},
  });
  const privateBoard = await create<Board>(base + '/boards', {
    kind: 'scrum', name: 'Личный план поверки', filterId: filter.id,
  });
  const privateSprint = await create<Sprint>('/boards/' + privateBoard.id + '/sprints', {name: 'Закрытое планирование'});
  const visibleIssue = await create<Issue>('/boards/' + privateBoard.id + '/issues', {
    title: 'Пересчитать стойки', sprintId: privateSprint.id, version: privateBoard.version,
  });
  assert.deepEqual((await list('sprint', visibleIssue.id)).groupValues, []);
  await response(await f.request(f.admin, '/boards/' + privateBoard.id + '/sprints/' + privateSprint.id + '/start', 'POST'), 200);
  await response(await f.request(f.admin, '/boards/' + privateBoard.id + '/sprints/' + privateSprint.id + '/complete', 'POST',
    {nextSprintId: null}), 200);
  assert.deepEqual((await list('sprint', visibleIssue.id)).groupValues, []);
  await rejected(await f.request(f.viewer, f.list + '?groupBy=мусор'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.outsider, f.list + '?groupBy=component'), 404, 'NOT_FOUND');
  const level = await create<{id: string}>(base + '/permission-levels', {
    name: 'Только руководитель', principals: ['role:admin'],
  });
  await response(await f.request(f.admin, '/issues/' + epic.key + '/security', 'PUT', {levelId: level.id}), 204);
  for (const groupBy of ['parent', 'epic'])
    assert.deepEqual((await list(groupBy, child.id)).groupValues, []);
  await f.db.pool.query(`UPDATE permission_rules SET principals=array_remove(principals,'role:viewer')
    WHERE action IN ('components.view', 'board.view')`);
  for (const groupBy of ['sprint', 'component'])
    assert.deepEqual((await list(groupBy)).groupValues, []);
});

test('personal list grouping is isolated by actor and rejects concurrent stale settings writes', async t => {
  const f = await issueFixture(t);
  const path = '/views/list-grouping';
  const read = async (actor = f.viewer) => response<{groupBy: string | null}>(await f.request(actor, path), 200);
  const save = (expected: string | null, groupBy: string | null) => f.request(f.viewer, path, 'PUT', {expected, groupBy});
  assert.deepEqual(await read(), {groupBy: null});
  const writes = await Promise.all([save(null, 'sprint'), save(null, 'labels')]);
  assert.deepEqual(writes.map(result => result.status).sort(), [200, 409]);
  const stored = await response<{groupBy: string}>(writes.find(result => result.status === 200)!, 200);
  await rejected(writes.find(result => result.status === 409)!, 409, 'LIST_GROUPING_STALE');
  assert.deepEqual(await read(), stored);
  assert.deepEqual(await read(f.member), {groupBy: null});
  await rejected(await save(stored.groupBy, 'мусор'), 400, 'INVALID_INPUT');
  await response(await save(stored.groupBy, null), 200);
  assert.deepEqual(await read(), {groupBy: null});
  await rejected(await f.request({...f.viewer, cookie: ''}, path), 401, 'UNAUTHENTICATED');
});
