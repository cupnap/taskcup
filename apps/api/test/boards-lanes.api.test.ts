import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Board, BoardIssue, BoardLane, BoardOverview, Issue, IssueOptions, Page } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

test('priority and project grouping persist and visible cards expose their grouping identities', async (t) => {
  const ctx = await issueFixture(t);
  const list = '/projects/' + ctx.main.id + '/boards';
  const board = await response<Board>(await ctx.request(ctx.admin, list, 'POST', {name: 'Очередь поставок', kind: 'kanban'}), 201);
  const path = '/boards/' + board.id;
  await response(await ctx.request(ctx.member, ctx.list, 'POST', {title: 'Проверить груз на складе'}), 201);
  const patch = (current: Board, swimlanes: string) => ({name: current.name, version: current.version, columns: current.columns, swimlanes});
  await rejected(await ctx.request(ctx.member, path, 'PATCH', patch(board, 'priority')), 403, 'FORBIDDEN');
  await rejected(await ctx.request(ctx.outsider, path), 404, 'NOT_FOUND');
  const priority = await response<Board>(await ctx.request(ctx.admin, path, 'PATCH', patch(board, 'priority')), 200);
  assert.equal(priority.swimlanes, 'priority');
  const project = await response<Board>(await ctx.request(ctx.admin, path, 'PATCH', patch(priority, 'project')), 200);
  assert.equal((await response<Board>(await ctx.request(ctx.viewer, path), 200)).swimlanes, 'project');
  const {items} = await response<Page<BoardIssue>>(await ctx.request(ctx.viewer, path + '/cards'), 200);
  const card = items[0] as BoardIssue & {projectId: string; projectName: string; priorityId: string};
  assert.equal(card.projectId, ctx.main.id);
  assert.ok(card.projectName);
  assert.ok(card.priorityId);
  await rejected(await ctx.request(ctx.admin, path, 'PATCH', patch(project, 'invalid')), 400, 'INVALID_INPUT');
});

test('visible parents and assigned users supply pageable business swimlanes', async t => {
  const f = await issueFixture(t);
  const project = '/projects/' + f.main.id;
  const board = await response<Board>(await f.request(f.admin, project + '/boards',
    'POST', {name: 'Экспедиция', kind: 'business'}), 201);
  const path = '/boards/' + board.id;
  const {types} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const create = async (title: string, fields: object = {}) =>
    response<Issue>(await f.request(f.member, f.list, 'POST', {title, ...fields}), 201);
  const story = await create('Пересчитать потери на терминале', {assigneeId: f.member.id});
  const child = await create('Сверить накладные', {typeId: types.find(({subtask}) => subtask)!.id, parentId: story.id});
  const unrelated = await create('Ответить на обращение клиента');
  const visibleLanes = (groupBy: string, who = f.viewer) =>
    f.request(who, path + '/lanes?groupBy=' + groupBy + '&limit=1').then(res => response<Page<BoardLane>>(res, 200));
  const parents = await visibleLanes('subtask');
  assert.deepEqual(parents.items, [{id: story.id, name: story.title}]);
  assert.ok(parents.nextCursor);
  const next = await response<Page<BoardLane>>(await f.request(f.viewer,
    path + '/lanes?' + new URLSearchParams({groupBy: 'subtask', limit: '1', cursor: parents.nextCursor})), 200);
  assert.deepEqual(next.items, [{id: 'other', name: null}]);
  const cards = await response<Page<BoardIssue>>(await f.request(f.viewer,
    path + '/cards?groupBy=subtask&laneId=' + story.id), 200);
  assert.deepEqual(new Set(cards.items.map(({id}) => id)), new Set([story.id, child.id]));
  assert.ok(cards.items.every(({laneId}) => laneId === story.id));

  const people = await visibleLanes('assignee');
  assert.deepEqual(people.items, [{id: f.member.id, name: story.assignee?.name}]);
  await rejected(await f.request(f.viewer,
    path + '/lanes?' + new URLSearchParams({groupBy: 'assignee', limit: '1', cursor: parents.nextCursor})), 400, 'INVALID_INPUT');
  const level = await response<{id: string}>(await f.request(f.admin, project + '/permission-levels', 'POST',
    {name: 'Закрытые претензии', principals: ['role:admin']}), 201);
  await response(await f.request(f.admin, '/issues/' + story.key + '/security', 'PUT', {levelId: level.id}), 204);
  assert.deepEqual((await visibleLanes('subtask')).items, [{id: 'other', name: null}]);
  assert.deepEqual((await visibleLanes('subtask', f.admin)).items, parents.items);
  const remaining = await response<Page<BoardIssue>>(await f.request(f.viewer, path + '/cards?groupBy=subtask&laneId=other'), 200);
  assert.deepEqual(remaining.items.map(({id}) => id), [unrelated.id]);
  await rejected(await f.request(f.viewer, path + '/cards/' + story.id + '?groupBy=subtask'), 404, 'NOT_FOUND');
  const {secret} = await response<{secret: string}>(await f.request(f.admin, '/profile/tokens', 'POST', {
    name: 'Чтение дорожек', scopes: ['read'],
  }), 201);
  const headers = {authorization: 'Bearer ' + secret, 'content-type': 'application/json'};
  const tokenLanes = await response<Page<BoardLane>>(await fetch(f.base + path + '/lanes?groupBy=subtask&limit=1', {headers}), 200);
  assert.deepEqual(tokenLanes.items, parents.items);
  await rejected(await fetch(f.base + path, {method: 'PATCH', headers, body: JSON.stringify({
    name: board.name, version: board.version, columns: board.columns, swimlanes: 'none',
  })}), 403, 'FORBIDDEN');
  const spec = await response<{paths: Record<string, {get?: {'x-permission': string; 'x-token-scopes': string[]}}>}>(
    await f.request(f.admin, '/openapi.json'), 200);
  const operation = spec.paths['/boards/{boardId}/lanes']?.get;
  assert.equal(operation?.['x-permission'], 'board.read');
  assert.ok(operation['x-token-scopes'].includes('read'));

  for (const [mode, id] of [['type', unrelated.typeId], ['priority', unrelated.priorityId], ['assignee', 'unassigned']]) {
    const current = await response<Board>(await f.request(f.admin, path), 200);
    await response(await f.request(f.admin, path, 'PATCH', {
      name: current.name, version: current.version, columns: current.columns, swimlanes: current.swimlanes,
      presentation: {colors: {mode, values: [{id, color: '#1a4bc4'}]}},
    }), 200);
    const displayed = await response<{items: BoardIssue[]}>(await f.request(f.viewer, path + '/cards/' + unrelated.id), 200);
    assert.equal(displayed.items[0]?.color, '#1a4bc4');
  }
});

test('Kanban sub-filter follows fix versions through release and unrelease in list, lane and changed-card reads', async t => {
  const f = await issueFixture(t);
  const project = '/projects/' + f.main.id;
  const board = await response<Board>(await f.request(f.admin, project + '/boards',
    'POST', {name: 'Упаковка и погрузка', kind: 'kanban'}), 201);
  const path = '/boards/' + board.id;
  const version = await response<{id: string}>(await f.request(f.admin, project + '/versions',
    'POST', {name: 'Новая линия разгрузки'}), 201);
  const current = await response<{id: string}>(await f.request(f.admin, project + '/versions',
    'POST', {name: 'Дополнительная смена'}), 201);
  const eligible = await response<Issue>(await f.request(f.admin, f.list, 'POST',
    {title: 'Проверить очередь на въезде', extensions: {fixVersions: [version.id]}}), 201);
  const mixed = await response<Issue>(await f.request(f.admin, f.list, 'POST',
    {title: 'Согласовать работу обеих линий', extensions: {fixVersions: [version.id, current.id]}}), 201);
  const noVersion = await response<Issue>(await f.request(f.admin, f.list, 'POST',
    {title: 'Уточнить номер ответственного'}), 201);
  const patch = (current: Board, subFilter: string | null, hideReleased = false) => ({
    name: current.name, version: current.version, columns: current.columns, swimlanes: 'query',
    presentation: {
      kanbanSubFilter: subFilter, hideReleased,
      lanes: [{name: 'С версией', q: 'fixVersion IS NOT EMPTY'}],
      colors: {mode: 'query', rules: [{q: 'fixVersion IS NOT EMPTY', color: '#026f90'}]},
    },
  });
  const configured = await response<Board>(await f.request(f.admin, path, 'PATCH',
    patch(board, 'fixVersion IN unreleasedVersions() OR fixVersion IS EMPTY')), 200);
  await rejected(await f.request(f.member, path, 'PATCH', patch(configured, 'labels IS EMPTY')), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, path, 'PATCH', patch(configured, 'fixVersion HERE')), 400, 'TQL_INVALID');
  const check = async (expected: boolean) => {
    const page = await response<Page<BoardIssue>>(await f.request(f.viewer, path + '/cards?laneId=query:0'), 200);
    assert.deepEqual(new Set(page.items.map(({id}) => id)), new Set(expected ? [eligible.id, mixed.id] : [mixed.id]));
    assert.ok(page.items.every(({color}) => color === '#026f90'));
    const fallback = await response<Page<BoardIssue>>(await f.request(f.viewer, path + '/cards?laneId=other'), 200);
    assert.deepEqual(fallback.items.map(({id}) => id), [noVersion.id]);
    const changed = await response<{items: BoardIssue[]}>(await f.request(f.viewer, path + '/cards/' + eligible.id), 200);
    assert.deepEqual(changed.items.map(({id}) => id), expected ? [eligible.id] : []);
    const overview = await response<BoardOverview>(await f.request(f.viewer, path + '/overview'), 200);
    assert.equal(overview.columns.reduce((sum, {count}) => sum + count, 0), expected ? 3 : 2);
  };
  const versionPath = project + '/versions/' + version.id;
  await check(true);
  await response(await f.request(f.admin, versionPath + '/release', 'POST', {}), 200);
  await check(false);
  await response(await f.request(f.admin, versionPath + '/unrelease', 'POST', {}), 200);
  await check(true);
  await response(await f.request(f.admin, versionPath + '/release', 'POST', {}), 200);
  const hidden = await response<Board>(await f.request(f.admin, path, 'PATCH', patch(configured, null, true)), 200);
  await check(false);
  await response(await f.request(f.admin, path, 'PATCH', patch(hidden, null)), 200);
  await check(true);
});
