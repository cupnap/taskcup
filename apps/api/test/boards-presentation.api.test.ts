import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Board, BoardIssue, Issue, Page } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

function boardPatch(board: Board, presentation: object, swimlanes: string = board.swimlanes) {
  return {name: board.name, version: board.version, columns: board.columns, swimlanes, presentation};
}

test('query lanes are ordered, paginated and colored using first matching rules', async t => {
  const ctx = await issueFixture(t);
  const board = await response<Board>(await ctx.request(ctx.admin, '/projects/' + ctx.main.id + '/boards',
    'POST', {name: 'План доставки', kind: 'kanban'}), 201);
  const path = '/boards/' + board.id;
  const road = await response<Issue>(await ctx.request(ctx.member, ctx.list, 'POST',
    {title: 'Доставка на север', labels: ['road', 'urgent']}), 201);
  const air = await response<Issue>(await ctx.request(ctx.member, ctx.list, 'POST',
    {title: 'Проверить расписание', labels: ['urgent']}), 201);
  const other = await response<Issue>(await ctx.request(ctx.member, ctx.list, 'POST', {title: 'Принять документы'}), 201);
  const changes = boardPatch(board, {
    lanes: [{name: 'Автомобильные', q: 'labels = road'}, {name: 'Срочные', q: 'labels = urgent'}],
    colors: {mode: 'query', rules: [{q: 'labels = urgent', color: '#bb3311'}, {q: 'labels = road', color: '#1155aa'}]},
  }, 'query');
  await response(await ctx.request(ctx.admin, path, 'PATCH', changes), 200);
  await rejected(await ctx.request(ctx.member, path, 'PATCH', changes), 403, 'FORBIDDEN');
  await rejected(await ctx.request(ctx.outsider, path + '/lanes'), 404, 'NOT_FOUND');
  type Lane = {id: string; name: string | null};
  type Card = BoardIssue & {laneId: string; color?: string};
  const first = await response<Page<Lane>>(await ctx.request(ctx.viewer, path + '/lanes?limit=2'), 200);
  assert.deepEqual(first.items.map(lane => lane.name), ['Автомобильные', 'Срочные']);
  assert.ok(first.nextCursor);
  const next = await response<Page<Lane>>(await ctx.request(ctx.viewer,
    path + '/lanes?limit=2&cursor=' + encodeURIComponent(first.nextCursor)), 200);
  const cards = await response<Page<Card>>(await ctx.request(ctx.viewer, path + '/cards'), 200);
  const byId = new Map(cards.items.map(card => [card.id, card]));
  assert.equal(byId.get(road.id)?.laneId, first.items[0]?.id);
  assert.equal(byId.get(air.id)?.laneId, first.items[1]?.id);
  assert.equal(byId.get(other.id)?.laneId, next.items[0]?.id);
  assert.equal(byId.get(road.id)?.color, '#bb3311');
  assert.equal(byId.get(air.id)?.color, '#bb3311');
  assert.equal(byId.get(other.id)?.color, undefined);
  const laneCards = await response<Page<Card>>(await ctx.request(ctx.viewer,
    path + '/cards?laneId=' + encodeURIComponent(first.items[1]!.id)), 200);
  assert.deepEqual(laneCards.items.map(card => card.id), [air.id]);
  await rejected(await ctx.request(ctx.viewer, path + '/lanes?limit=-1'), 400, 'INVALID_INPUT');
});

test('board and backlog card layouts are independent and board settings require the current version', async t => {
  const ctx = await issueFixture(t);
  const board = await response<Board>(await ctx.request(ctx.admin, '/projects/' + ctx.main.id + '/boards',
    'POST', {name: 'Комплектация заказа', kind: 'scrum'}), 201);
  const path = '/boards/' + board.id;
  const patch = boardPatch(board, {cardLayout: {board: ['priority', 'assignee'], backlog: ['status']}});
  await response(await ctx.request(ctx.admin, path, 'PATCH', patch), 200);
  const loaded = await response<{presentation: {cardLayout: object}}>(await ctx.request(ctx.viewer, path), 200);
  assert.deepEqual(loaded.presentation.cardLayout, {board: ['priority', 'assignee'], backlog: ['status']});
  await rejected(await ctx.request(ctx.admin, path, 'PATCH', patch), 409, 'BOARD_VERSION_CONFLICT');
  await rejected(await ctx.request(ctx.admin, path, 'PATCH', boardPatch(board, {
    cardLayout: {board: ['priority', 'assignee', 'status', 'title'], backlog: []},
  })), 400, 'INVALID_INPUT');
});

test('business board starts with one workflow status in each column', async t => {
  const ctx = await issueFixture(t);
  const board = await response<Board>(await ctx.request(ctx.admin, '/projects/' + ctx.main.id + '/boards',
    'POST', {name: 'Обращения поставщиков', kind: 'business'}), 201);
  assert.deepEqual(board.columns.map(column => [column.name, column.statusIds]), board.statuses.map(status => [status.name, [status.id]]));
});

test('board calendar and sprint estimation persist with strict input validation', async t => {
  const ctx = await issueFixture(t);
  const board = await response<Board>(await ctx.request(ctx.admin, '/projects/' + ctx.main.id + '/boards',
    'POST', {name: 'Календарь приёмки', kind: 'scrum'}), 201);
  const path = '/boards/' + board.id;
  const calendar = {timeZone: 'Europe/Athens', weekdays: [1, 2, 3, 4, 5], holidays: ['2026-12-24', '2026-12-25']};
  await response(await ctx.request(ctx.admin, path, 'PATCH',
    boardPatch(board, {calendar, estimation: {mode: 'originalEstimate'}})), 200);
  const loaded = await response<{presentation: {calendar: object; estimation: object}}>(await ctx.request(ctx.viewer, path), 200);
  assert.deepEqual(loaded.presentation.calendar, calendar);
  assert.deepEqual(loaded.presentation.estimation, {mode: 'originalEstimate'});
  await rejected(await ctx.request(ctx.admin, path, 'PATCH', boardPatch(board, {
    calendar: {...calendar, holidays: ['2026-02-30']},
  })), 400, 'INVALID_INPUT');
});

test('Kanban sub-filter and issue detail settings are validated independently', async t => {
  const ctx = await issueFixture(t);
  const board = await response<Board>(await ctx.request(ctx.admin, '/projects/' + ctx.main.id + '/boards',
    'POST', {name: 'Отгрузка', kind: 'kanban'}), 201);
  const path = '/boards/' + board.id;
  const detail = {fields: ['status', 'assignee'], tabs: ['activity']};
  await response(await ctx.request(ctx.admin, path, 'PATCH',
    boardPatch(board, {kanbanSubFilter: 'labels != released', detail})), 200);
  const loaded = await response<{presentation: {kanbanSubFilter: string; detail: object}}>(await ctx.request(ctx.viewer, path), 200);
  assert.equal(loaded.presentation.kanbanSubFilter, 'labels != released');
  assert.deepEqual(loaded.presentation.detail, detail);
});
