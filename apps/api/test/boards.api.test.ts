import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { io } from 'socket.io-client';
import type {
  ApiErrorBody, Board, BoardEpic, BoardIssue, BoardMoveResult, BoardOverview, BoardSummary, DeliveredEvent,
  Issue, IssueOptions, Page, Sprint, UpdateBoard, WorkflowScheme,
} from '@taskcup/shared';
import { registerIssueVisibility } from '../src/modules/issues';
import { issueFixture, rejected, response } from './issues-fixture';

async function fixture(t: TestContext) {
  const ctx = await issueFixture(t);
  const list = '/projects/' + ctx.main.id + '/boards';
  const kanban = async () => {
    const board = await response<Board>(await ctx.request(ctx.admin, list, 'POST', {name: 'Поставка на склады', kind: 'kanban'}), 201);
    const path = '/boards/' + board.id;
    return {...ctx, board, path};
  };
  const create = async (title: string, extra: Record<string, unknown> = {}) =>
    response<Issue>(await ctx.request(ctx.member, ctx.list, 'POST', {title, ...extra}), 201);
  return {...ctx, boards: list, kanban, create};
}

function settings(board: Board): UpdateBoard {
  return {name: board.name, version: board.version, swimlanes: 'none', columns: board.columns};
}

test('boards expose configuration and WIP to viewers; managers can edit and unmapped statuses stay off the board', async (t) => {
  const ctx = await fixture(t);
  const {request, admin, member, viewer, outsider, boards, create} = ctx;
  const {board, path} = await ctx.kanban();
  assert.equal((await response<Page<BoardSummary>>(await request(viewer, boards), 200)).items.length, 2);
  assert.equal((await response<Board>(await request(viewer, path), 200)).kind, 'kanban');
  await rejected(await request(outsider, path), 404, 'NOT_FOUND');
  await rejected(await request(member, boards, 'POST', {name: 'Другая', kind: 'kanban'}), 403, 'FORBIDDEN');
  const [todo, working, done] = board.columns;
  const patch: UpdateBoard = {
    ...settings(board), columns: [{...todo!, wipLimit: 1}, {...working!, statusIds: []}, done!],
  };
  await rejected(await request(member, path, 'PATCH', patch), 403, 'FORBIDDEN');
  const configured = await response<Board>(await request(admin, path, 'PATCH', patch), 200);
  assert.equal(configured.version, board.version + 1);
  assert.deepEqual(configured.unmappedStatuses.map(({id}) => id), working!.statusIds);
  const visible = await create('Проверить маршрут экспедиции', {extensions: {storyPoints: 2.5}});
  const second = await create('Обновить памятку для водителей', {extensions: {storyPoints: 5}});
  await create('Не показывать статус из незакреплённой колонки', {statusId: working!.statusIds[0]});
  const overview = await response<BoardOverview>(await request(viewer, path + '/overview'), 200);
  assert.deepEqual(overview.columns.find(({columnId}) => columnId === todo!.id), {
    columnId: todo!.id, count: 2, points: 7.5, wipCount: 2, overLimit: true,
  });
  const {items} = await response<Page<BoardIssue>>(await request(viewer, path + '/cards?limit=100'), 200);
  assert.equal(items.length, 2);
  assert.equal(items[0]?.id, visible.id);
  const column = path + '/cards?columnId=' + todo!.id + '&limit=1';
  const firstPage = await response<Page<BoardIssue>>(await request(viewer, column), 200);
  assert.deepEqual(firstPage.items.map(({id}) => id), [visible.id]);
  assert.ok(firstPage.nextCursor);
  const lastPage = await response<Page<BoardIssue>>(await request(viewer, column + '&cursor=' + firstPage.nextCursor), 200);
  assert.deepEqual(lastPage.items.map(({id}) => id), [second.id]);
  assert.equal(lastPage.nextCursor, null);
  await rejected(await request(viewer, column + '&cursor=opaque'), 400, 'INVALID_INPUT');
  await rejected(await request(viewer, path + '/move', 'POST', {version: configured.version, issueIds: [visible.id]}), 403, 'FORBIDDEN');
  const moved = await response<BoardMoveResult>(await request(member, path + '/move', 'POST', {
    version: configured.version, issueIds: [visible.id], columnId: done!.id,
  }), 200);
  assert.equal(moved.kind, 'moved');
  if (moved.kind === 'moved') assert.equal(moved.items[0]?.statusId, done!.statusIds[0]);
});

test('quick filters intersect visible board cards, counts, points and WIP', async (t) => {
  const ctx = await fixture(t);
  const {request, admin, viewer, outsider, create, main} = ctx;
  const {board, path} = await ctx.kanban();
  const column = board.columns[0]!;
  const configured = await response<Board>(await request(admin, path, 'PATCH', {
    ...settings(board),
    columns: [{...column, wipLimit: 1}, ...board.columns.slice(1)],
    quickFilters: [
      {name: 'Приёмка или трещины', q: 'labels = "приёмка" OR summary ~ "трещины" ORDER BY updated DESC'},
      {name: 'Северный склад', q: 'labels = "северный склад"'},
      {name: 'Без совпадений', q: 'labels = "архивный акт"'},
    ],
  }), 200);
  const [receiving, north, empty] = configured.quickFilters;
  const matched = await create('Проверить пломбы на воротах склада', {
    labels: ['приёмка', 'северный склад'], extensions: {storyPoints: 2.5},
  });
  await create('Сверить акты приёмки южной смены', {labels: ['приёмка'], extensions: {storyPoints: 5}});
  const other = await create('Обновить окно доставки', {labels: ['северный склад'], extensions: {storyPoints: 3}});
  const hidden = await create('Расследовать трещины на закрытом участке', {
    labels: ['северный склад'], extensions: {storyPoints: 13},
  });
  const level = await response<{id: string}>(await request(admin, '/projects/' + main.id + '/permission-levels', 'POST', {
    name: 'Учёт закрытого участка', principals: ['role:admin'],
  }), 201);
  await response(await request(admin, '/issues/' + hidden.key + '/security', 'PUT', {levelId: level.id}), 204);

  const query = (...ids: string[]) => '?' + new URLSearchParams(ids.map(id => ['quickFilterId', id]));
  const filters = query(receiving!.id, north!.id);
  for (const [actor, expected, points] of [[viewer, [matched.id], 2.5], [admin, [matched.id, hidden.id], 15.5]] as const) {
    const cards = await response<Page<BoardIssue>>(await request(actor, path + '/cards' + filters), 200);
    assert.deepEqual(cards.items.map(({id}) => id), expected);
    const overview = await response<BoardOverview>(await request(actor, path + '/overview' + filters), 200);
    assert.deepEqual(overview.columns[0], {
      columnId: column.id, count: expected.length, points, wipCount: expected.length, overLimit: expected.length > 1,
    });
  }
  const changed = async (issueId: string) =>
    request(viewer, path + '/cards/' + issueId + filters);
  assert.deepEqual((await response<{items: BoardIssue[]}>(await changed(matched.id), 200)).items.map(({id}) => id), [matched.id]);
  assert.deepEqual(await response(await changed(other.id), 200), {items: []});
  await rejected(await changed(hidden.id), 404, 'NOT_FOUND');
  const noMatch = await response<BoardOverview>(await request(viewer, path + '/overview' + query(empty!.id)), 200);
  assert.deepEqual(noMatch.columns[0], {columnId: column.id, count: 0, points: 0, wipCount: 0, overLimit: false});
  for (const endpoint of ['/cards', '/overview', '/cards/' + matched.id]) {
    await rejected(await request(viewer, path + endpoint + query('не идентификатор')), 400, 'INVALID_INPUT');
    await rejected(await request(viewer, path + endpoint + query(randomUUID())), 404, 'NOT_FOUND');
    await rejected(await request(outsider, path + endpoint + filters), 404, 'NOT_FOUND');
  }
});

test('cross-column drags use the transition policy and let the user select among available statuses', async (t) => {
  const ctx = await fixture(t);
  const {request, admin, member, create, db, main} = ctx;
  const {board, path} = await ctx.kanban();
  const [todo, working, done] = board.columns;
  const {rows: [{id: qa} = {id: ''}]} = await db.pool.query<{id: string}>(
    "INSERT INTO issue_statuses(project_id,name,category,position) VALUES ($1,'Приёмочные испытания','in_progress',4) RETURNING id",
    [main.id],
  );
  const configured = await response<Board>(await request(admin, path, 'PATCH', {
    ...settings(board), columns: [todo, {...working, statusIds: [...working!.statusIds, qa]}, done],
  }), 200);
  const issue = await create('Уточнить дату приёмки оборудования');
  const {rows: [scheme]} = await db.pool.query<{live: WorkflowScheme}>('SELECT live FROM workflow_schemes WHERE project_id=$1', [main.id]);
  const live = scheme!.live;
  live.statuses.push({id: qa, name: 'Приёмочные испытания', category: 'in_progress', color: '#7a5cc7'});
  const flow = live.workflows[0]!;
  flow.statusIds.push(qa);
  flow.transitions = [
    ...working!.statusIds.map((to) => ({from: null, to, name: 'В работу'})),
    {from: null, to: qa, name: 'На приёмку', requiredFields: ['dueDate' as const]},
  ];
  await db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [main.id, live]);
  const move = (columnId: string, statusId?: string) => request(member, path + '/move', 'POST', {
    version: configured.version, issueIds: [issue.id], columnId, statusId,
  });
  await rejected(await move(done!.id), 409, 'ISSUE_TRANSITION_UNAVAILABLE');
  const choice = await response<BoardMoveResult>(await move(working!.id), 200);
  assert.equal(choice.kind, 'chooseTransition');
  if (choice.kind === 'chooseTransition') assert.deepEqual(choice.statuses.map(({id}) => id), [...working!.statusIds, qa]);
  assert.equal((await response<Issue>(await request(member, '/issues/' + issue.key), 200)).statusId, issue.statusId);
  const required = await response<ApiErrorBody>(await move(working!.id, qa), 422);
  assert.equal(required.error.code, 'WORKFLOW_REQUIRED_FIELD');
  assert.deepEqual(required.error.details, {field: 'dueDate', statusId: qa});
  const moved = await response<BoardMoveResult>(await request(member, path + '/move', 'POST', {
    version: configured.version, issueIds: [issue.id], columnId: working!.id, statusId: qa,
    fields: {dueDate: '2026-12-11'},
  }), 200);
  assert.equal(moved.kind, 'moved');
  const updated = await response<Issue>(await request(member, '/issues/' + issue.key), 200);
  assert.equal(updated.statusId, qa);
  assert.equal(updated.dueDate, '2026-12-11');
});

test('visibility filters cards, aggregates, rank anchors and WebSocket events', async (t) => {
  const ctx = await fixture(t);
  const {base, request, admin, viewer, create} = ctx;
  const {board, path} = await ctx.kanban();
  const shown = await create('Сверка итоговой накладной');
  const hidden = await create('Внутренняя проверка поставщика', {extensions: {storyPoints: 13}});
  t.after(registerIssueVisibility((access, actor) => {
    const allowed = access.accessibleProjects(actor, 'issue.view');
    return {
      sql: `SELECT i.* FROM issues i JOIN (${allowed.sql}) p ON p.id=i.project_id
        WHERE i.deleted_at IS NULL AND ($4::boolean OR i.id<>$5)`,
      values: [...allowed.values, String(actor.id === admin.id), hidden.id],
    };
  }));
  const cards = await response<Page<BoardIssue>>(await request(viewer, path + '/cards'), 200);
  assert.deepEqual(cards.items.map(({id}) => id), [shown.id]);
  const lookup = path + '/cards/';
  assert.deepEqual((await response<{items: BoardIssue[]}>(await request(viewer, lookup + shown.id), 200))
    .items.map(({id}) => id), [shown.id]);
  await rejected(await request(viewer, lookup + hidden.id), 404, 'NOT_FOUND');
  await rejected(await request(viewer, lookup + randomUUID()), 404, 'NOT_FOUND');
  await rejected(await request(viewer, lookup + 'мусор'), 400, 'INVALID_INPUT');
  await rejected(await request(viewer, lookup + shown.id + '?limit=xyz'), 400, 'INVALID_INPUT');
  const stats = await response<BoardOverview>(await request(viewer, path + '/overview'), 200);
  assert.equal(stats.columns[0]?.count, 1);
  assert.equal(stats.columns[0]?.points, 0);
  const socket = io(new URL(base).origin, {
    transports: ['websocket'], autoConnect: false, timeout: 2000, reconnection: false,
    extraHeaders: {cookie: viewer.cookie, origin: 'http://taskcup.test'},
  });
  t.after(() => {socket.disconnect();});
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
    socket.connect();
  });
  assert.deepEqual(await socket.timeout(2000).emitWithAck('project.subscribe', {projectId: board.projectId}), {ok: true});
  const received: DeliveredEvent[] = [];
  socket.on('project.event', (event: DeliveredEvent) => received.push(event));
  for (const issue of [hidden, shown]) {
    const result = await response<BoardMoveResult>(await request(admin, path + '/move', 'POST', {
      version: board.version, issueIds: [issue.id],
    }), 200);
    assert.equal(result.kind, 'moved');
  }
  for (let attempt = 0; attempt < 80 && !received.some(({type, payload}) => type === 'issue.updated' && payload.issueId === shown.id); attempt++)
    await delay(25);
  assert.ok(received.some(({type, payload}) => type === 'issue.updated' && payload.issueId === shown.id));
  assert.ok(!received.some(({payload}) => 'issueId' in payload && payload.issueId === hidden.id));
  await rejected(await request(ctx.member, path + '/move', 'POST', {
    version: board.version, issueIds: [shown.id], beforeId: hidden.id,
  }), 404, 'NOT_FOUND');
});

test('moves reject deleted issues, stale columns, closed sprints and malformed or missing resources', async (t) => {
  const ctx = await fixture(t);
  const {request, admin, member, viewer, boards, create} = ctx;
  const {board, path} = await ctx.kanban();
  const issue = await create('Подготовить выгрузку для регионов');
  const move = (input: Record<string, unknown>) => request(member, path + '/move', 'POST', {
    version: board.version, issueIds: [issue.id], ...input,
  });
  await rejected(await request(viewer, '/boards/доска'), 400, 'INVALID_INPUT');
  await rejected(await request(viewer, '/boards/' + randomUUID()), 404, 'NOT_FOUND');
  await rejected(await request(viewer, path + '/cards?view=мусор'), 400, 'INVALID_INPUT');
  await rejected(await request(viewer, path + '/cards?columnId=' + randomUUID()), 404, 'NOT_FOUND');
  await rejected(await move({columnId: 'колонка'}), 400, 'INVALID_INPUT');
  await rejected(await move({columnId: randomUUID()}), 404, 'NOT_FOUND');
  await rejected(await move({columnId: board.columns[0]!.id, sprintId: randomUUID()}), 400, 'INVALID_INPUT');
  await rejected(await move({issueIds: [randomUUID()]}), 404, 'NOT_FOUND');
  const statusId = board.columns[0]!.statusIds[0]!;
  await rejected(await request(admin, path, 'PATCH', {
    ...settings(board), columns: board.columns.map((column) => ({...column, statusIds: [statusId]})),
  }), 400, 'INVALID_INPUT');
  await response<Board>(await request(admin, path, 'PATCH', {...settings(board), columns: board.columns.slice(0, 2)}), 200);
  await rejected(await move({columnId: board.columns[2]!.id}), 409, 'BOARD_VERSION_CONFLICT');
  await response(await request(admin, '/issues/' + issue.key, 'DELETE'), 204);
  await rejected(await move({version: board.version + 1}), 404, 'NOT_FOUND');

  const {items} = await response<Page<Board>>(await request(member, boards), 200);
  const scrum = items.find(({kind}) => kind === 'scrum')!;
  const sprints = '/boards/' + scrum.id + '/sprints';
  const sprint = await response<Sprint>(await request(member, sprints, 'POST', {name: 'Итерация 12'}), 201);
  const pending = await create('Пересчитать график погрузки');
  await response(await request(member, sprints + '/' + sprint.id + '/start', 'POST'), 200);
  await response(await request(member, sprints + '/' + sprint.id + '/complete', 'POST', {nextSprintId: null}), 200);
  await rejected(await request(member, '/boards/' + scrum.id + '/move', 'POST', {
    version: 1, issueIds: [pending.id], sprintId: sprint.id,
  }), 409, 'SPRINT_COMPLETED');
  const scrumBoard = await response<Board>(await request(member, '/boards/' + scrum.id), 200);
  await rejected(await request(member, '/boards/' + scrum.id + '/move', 'POST', {
    version: scrumBoard.version, issueIds: [pending.id], columnId: scrumBoard.columns[1]!.id, activeSprintId: sprint.id,
  }), 409, 'SPRINT_COMPLETED');
});

test('Kanban backlog hides its column and filters issue hierarchy without exposing unrelated cards', async (t) => {
  const ctx = await fixture(t);
  const {request, admin, member, viewer, create, options} = ctx;
  const {board, path} = await ctx.kanban();
  const [todo, , done] = board.columns;
  await response<Board>(await request(admin, path, 'PATCH', {
    ...settings(board), columns: board.columns.map((column) => ({...column, backlog: column.id === todo!.id})),
  }), 200);
  const issueOptions = await response<IssueOptions>(await request(viewer, options), 200);
  const epic = await create('Автоматизация складской приёмки', {typeId: issueOptions.types.find((type) => type.epic)?.id});
  const child = await create('Сверить реестр оборотной тары', {assigneeId: member.id, labels: ['тара']});
  const completed = await create('Закрыть заявку на возврат', {parentId: epic.id, statusId: done!.statusIds[0]});
  await rejected(await request(viewer, path + '/epic', 'POST', {issueIds: [child.id], epicId: epic.id}), 403, 'FORBIDDEN');
  await rejected(await request(member, path + '/epic', 'POST', {issueIds: [child.id], epicId: randomUUID()}), 404, 'NOT_FOUND');
  const assigned = await response<BoardMoveResult>(await request(member, path + '/epic', 'POST', {
    issueIds: [child.id], epicId: epic.id,
  }), 200);
  assert.equal(assigned.kind, 'moved');
  if (assigned.kind === 'moved') assert.equal(assigned.items[0]?.epicId, epic.id);
  const {items: epics} = await response<Page<BoardEpic>>(await request(viewer, path + '/epics'), 200);
  assert.deepEqual(epics, [{id: epic.id, key: epic.key, title: epic.title, done: 1, total: 2}]);
  const level = await response<{id: string}>(await request(admin, '/projects/' + ctx.main.id + '/permission-levels', 'POST',
    {name: 'Претензии к поставщику', principals: ['role:admin']}), 201);
  await response(await request(admin, '/issues/' + completed.key + '/security', 'PUT', {levelId: level.id}), 204);
  const empty = await create('Подготовить новый участок разгрузки', {typeId: epic.typeId});
  for (const person of [viewer, admin]) {
    const first = await response<Page<BoardEpic>>(await request(person, path + '/epics?limit=1'), 200);
    assert.deepEqual(first.items.map(({id, total, done}) => [id, total, done]),
      [[epic.id, person === admin ? 2 : 1, person === admin ? 1 : 0]]);
    assert.ok(first.nextCursor);
    const second = await response<Page<BoardEpic>>(await request(person,
      path + '/epics?' + new URLSearchParams({limit: '1', cursor: first.nextCursor})), 200);
    assert.deepEqual(second.items.map(({id, total, done}) => [id, total, done]), [[empty.id, 0, 0]]);
    assert.equal(second.nextCursor, null);
  }
  const cards = (query: string) => request(member, path + '/cards?' + query).then((res) => response<Page<BoardIssue>>(res, 200));
  assert.ok(!(await cards('view=board')).items.some(({id}) => id === child.id));
  const filters = new URLSearchParams({view: 'backlog', epicId: epic.id, label: 'тара', mine: 'true', recent: 'true'});
  assert.deepEqual((await cards(filters.toString())).items.map(({id}) => id), [child.id]);
  await rejected(await request(member, ctx.list, 'POST', {title: 'Неверная оценка', extensions: {storyPoints: -1}}), 400, 'INVALID_INPUT');
  await create('Оценка импортированной задачи', {extensions: {storyPoints: 1e308}});
  await create('Оценка второй импортированной задачи', {extensions: {storyPoints: 1e308}});
  const overview = await response<BoardOverview>(await request(viewer, path + '/overview'), 200);
  assert.equal(overview.backlog[0]?.points, Number.MAX_VALUE);
});

test('epics stay in their panel, outside Kanban WIP, backlog pages and Scrum sprint assignment', async (t) => {
  const ctx = await fixture(t);
  const {request, member, viewer, create, options, boards} = ctx;
  const {board, path} = await ctx.kanban();
  const {types} = await response<IssueOptions>(await request(member, options), 200);
  const epic = await create('Перевод северных складов на новый регламент', {
    typeId: types.find(({epic}) => epic)!.id, extensions: {storyPoints: 21},
  });
  const issue = await create('Согласовать регламент с начальником смены', {parentId: epic.id});
  const {items} = await response<Page<BoardIssue>>(await request(viewer, path + '/cards?columnId=' + board.columns[0]!.id), 200);
  assert.deepEqual(items.map(({id}) => id), [issue.id]);
  const overview = await response<BoardOverview>(await request(viewer, path + '/overview'), 200);
  assert.equal(overview.columns[0]?.wipCount, 1);
  const {items: epics} = await response<Page<BoardEpic>>(await request(viewer, path + '/epics'), 200);
  assert.deepEqual(epics.map(({id, total}) => [id, total]), [[epic.id, 1]]);
  const {items: [scrum]} = await response<Page<BoardSummary>>(await request(viewer, boards), 200);
  const scrumPath = '/boards/' + scrum!.id;
  const {items: backlog} = await response<Page<BoardIssue>>(await request(viewer, scrumPath + '/cards?view=backlog'), 200);
  assert.deepEqual(backlog.map(({id}) => id), [issue.id]);
  const sprint = await response<Sprint>(await request(member, scrumPath + '/sprints', 'POST', {name: 'Новый регламент разгрузки'}), 201);
  await rejected(await request(member, scrumPath + '/move', 'POST', {
    issueIds: [epic.id], version: 1, sprintId: sprint.id,
  }), 404, 'NOT_FOUND');
});

test('column WIP minimum persists, validates its bounds and respects board access', async (t) => {
  const ctx = await fixture(t);
  const {board, path} = await ctx.kanban();
  const column = board.columns[0]!;
  const input = {...settings(board), columns: [{...column, wipMinimum: 2, wipLimit: 4}, ...board.columns.slice(1)]};
  await rejected(await ctx.request(ctx.member, path, 'PATCH', input), 403, 'FORBIDDEN');
  await rejected(await ctx.request(ctx.outsider, path), 404, 'NOT_FOUND');
  const saved = await response<Board>(await ctx.request(ctx.admin, path, 'PATCH', input), 200);
  assert.equal((saved.columns[0] as unknown as {wipMinimum: number}).wipMinimum, 2);
  const reloaded = await response<Board>(await ctx.request(ctx.viewer, path), 200);
  assert.equal((reloaded.columns[0] as unknown as {wipMinimum: number}).wipMinimum, 2);
  await rejected(await ctx.request(ctx.admin, path, 'PATCH', {
    ...settings(saved), columns: [{...saved.columns[0]!, wipMinimum: 5, wipLimit: 4}, ...saved.columns.slice(1)],
  }), 400, 'INVALID_INPUT');
});
