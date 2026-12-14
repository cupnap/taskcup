import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Board, BoardIssue, BoardOverview, Issue, IssueOptions, Page, Sprint } from '@taskcup/shared';
import {defaultIssueVisibility,registerIssueVisibility} from '../src/modules/issues';
import { issueFixture, rejected, response } from './issues-fixture';

test('Scrum backlog summary tracks movement, estimates, labels and visibility with the same counts as issue-level TQL', async t => {
  const f = await issueFixture(t);
  const q = 'project = SHIP AND (labels != "отменено" OR labels IS EMPTY) ORDER BY created DESC';
  const fallbackQ = 'project = SHIP AND (labels != "отменено" OR labels IS EMPTY) AND rank > 0';
  const makeBoard = async (q: string, name: string) => {
    const {id: filterId} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
      q, name, share: {kind: 'all'},
    }), 201);
    return response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
      filterId, name, kind: 'scrum',
    }), 201);
  };
  const primary = await makeBoard(q, 'Сортировка грузов по маршрутам');
  const reference = await makeBoard(fallbackQ, 'Сверка маршрутов по номерам накладных');
  const personal = await makeBoard('project = SHIP AND reporter = currentUser()', 'Мои заявки на перевозку');
  const get = (board: Board, reader: typeof f.admin) => f.request(reader, '/boards/' + board.id + '/overview')
    .then(result => response<BoardOverview>(result, 200));
  const create = (title: string, labels: string[], storyPoints: number) =>
    f.request(f.admin, f.list, 'POST', {title, labels, extensions: {storyPoints}}).then(result => response<Issue>(result, 201));
  const express = await create('Экспресс-груз из Измаила', ['рейс', 'доставка'], 3);
  const evening = await create('Распределение вечерней смены', [], 5);
  const canceled = await create('Забрать отменённую накладную', ['отменено'], 8);
  const {rows: [level]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Только диспетчеры',ARRAY['role:admin']) RETURNING id",
    [f.main.id],
  );
  const expectBacklog = async (reader: typeof f.admin, expected: BoardOverview['backlog']) => {
    const overview = await get(primary, reader);
    assert.deepEqual(overview.backlog, expected);
    assert.deepEqual(overview.backlog, (await get(reference, reader)).backlog);
  };
  await expectBacklog(f.viewer, [{sprintId: null, count: 2, points: 8}]);
  assert.deepEqual((await get(personal, f.admin)).backlog, [{sprintId: null, count: 3, points: 16}]);
  assert.deepEqual((await get(personal, f.viewer)).backlog, []);
  // Two writers change the dimensions of different cards while another transaction rolls back.
  await Promise.all([
    f.db.pool.query('UPDATE issues SET security_level_id=$2,story_points=13 WHERE id=$1', [evening.id, level!.id]),
    f.db.pool.query('UPDATE issues SET labels=ARRAY[$2],story_points=1.5 WHERE id=$1', [canceled.id, 'повторный рейс']),
  ]);
  await assert.rejects(() => f.db.transaction(async ({client}) => {
    await client.query('UPDATE issues SET deleted_at=now() WHERE id=$1', [express.id]);
    throw new Error('test rollback');
  }), /test rollback/);
  await expectBacklog(f.admin, [{sprintId: null, count: 3, points: 17.5}]);
  await expectBacklog(f.viewer, [{sprintId: null, count: 2, points: 4.5}]);
  const path = '/boards/' + primary.id;
  const sprint = await response<Sprint>(await f.request(f.admin, path + '/sprints', 'POST', {name: 'Первая машина'}), 201);
  await response(await f.request(f.admin, path + '/move', 'POST', {
    version: primary.version, issueIds: [express.id], sprintId: sprint.id,
  }), 200);
  const after = await get(primary, f.viewer);
  assert.deepEqual(after.backlog.find(({sprintId}) => sprintId === sprint.id), {sprintId: sprint.id, count: 1, points: 3});
  assert.deepEqual(after.backlog.find(({sprintId}) => sprintId === null), {sprintId: null, count: 1, points: 1.5});
  await f.db.pool.query('UPDATE issues SET archived_at=now() WHERE id=$1', [canceled.id]);
  await f.db.pool.query('UPDATE issues SET deleted_at=now() WHERE id=$1', [express.id]);
  await expectBacklog(f.viewer, []);
  await response(await f.request(f.member, f.list, 'POST', {title: 'Моя заявка на внеплановый рейс'}), 201);
  await f.db.pool.query(`
    UPDATE permission_rules r SET principals=ARRAY['role:admin','author'] FROM projects p
    WHERE p.id=$1 AND p.permission_scheme_id=r.scheme_id AND r.action='issue.view'`, [f.main.id]);
  await expectBacklog(f.member, [{sprintId: null, count: 1, points: 0}]);
  await expectBacklog(f.viewer, []);
});

test('saved TQL determines board membership while filter sharing and issue visibility are checked independently', async (t) => {
  const f = await issueFixture(t);
  const second = await f.project('WARE');
  const receiver = await f.user('Руководитель соседнего склада');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [second.id, receiver.id]);
  const privateProject = await f.project('VAULT', f.outsider);
  const createIssue = (project: string, title: string, person = f.admin) =>
    f.request(person, '/projects/' + project + '/issues', 'POST', {title}).then((r) => response<Issue>(r, 201));
  const main = await createIssue(f.main.id, 'Приёмка замороженных грузов');
  const cross = await createIssue(second.id, 'Приёмка комплектующих со второй линии');
  await createIssue(second.id, 'Уточнить адрес разгрузки');
  await createIssue(privateProject.id, 'Приёмка закрытых поставок', f.outsider);
  const {id: filterId} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Контроль приёмки', q: 'summary ~ "Приёмка"', share: {kind: 'private'},
  }), 201);
  const path = '/projects/' + f.main.id + '/boards';
  await rejected(await f.request(f.admin, path, 'POST', {name: 'Некорректная', kind: 'kanban', filterId: 'мусор'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, path, 'POST', {name: 'Отсутствует', kind: 'kanban', filterId: randomUUID()}), 404, 'NOT_FOUND');
  const board = await response<Board>(await f.request(f.admin, path, 'POST', {name: 'Приёмка по складам', kind: 'kanban', filterId}), 201);
  const boardPath = '/boards/' + board.id;
  const cards = async (actor: typeof f.admin) =>
    (await response<Page<BoardIssue>>(await f.request(actor, boardPath + '/cards'), 200)).items.map(({id}) => id).sort();
  assert.deepEqual(await cards(f.admin), [main.id, cross.id].sort());
  await rejected(await f.request(f.viewer, boardPath), 404, 'NOT_FOUND');
  await response(await f.request(f.admin, '/query/filters/' + filterId, 'PATCH', {share: {kind: 'all'}}), 200);
  assert.deepEqual(await cards(f.viewer), [main.id]);
  const crossBoard = await response<Board>(await f.request(receiver, boardPath), 200);
  assert.equal(crossBoard.projectId, null);
  assert.equal(crossBoard.location, undefined);
  assert.ok(crossBoard.statuses.length && crossBoard.statuses.every(({projectId}) => projectId === second.id));
  assert.ok((await response<Page<Board>>(await f.request(receiver, '/boards'), 200)).items.some(({id}) => id === board.id));
  assert.deepEqual(await cards(receiver), [cross.id]);
  await response(await f.request(f.admin, '/query/filters/' + filterId, 'PATCH', {q: 'summary ~ "разгрузки"'}), 200);
  assert.deepEqual(await cards(f.viewer), []);
  await response(await f.request(f.admin, '/query/filters/' + filterId, 'PATCH', {share: {kind: 'private'}}), 200);
  await rejected(await f.request(f.viewer, boardPath + '/cards'), 404, 'NOT_FOUND');
  assert.deepEqual(await response(await f.request(receiver, boardPath), 404),
    await response(await f.request(receiver, '/boards/' + randomUUID()), 404));
});

test('a board administrator can change settings and move a board to a personal location', async (t) => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/boards';
  const board = await response<Board>(await f.request(f.admin, path, 'POST', {name: 'Отгрузки', kind: 'kanban', administratorIds: [f.member.id]}), 201);
  const route = '/boards/' + board.id;
  const settings = {name: 'Контроль отгрузок', version: board.version, swimlanes: board.swimlanes, columns: board.columns};
  await rejected(await f.request(f.viewer, route, 'PATCH', settings), 403, 'FORBIDDEN');
  const updated = await response<Board>(await f.request(f.member, route, 'PATCH', {...settings, location: {kind: 'user', id: f.member.id}}), 200);
  assert.deepEqual(updated.location, {kind: 'user', id: f.member.id});
  assert.ok(!(await response<Page<Board>>(await f.request(f.member, path), 200)).items.some(({id}) => id === board.id));
  assert.ok((await response<Page<Board>>(await f.request(f.member, '/boards?location=personal'), 200)).items.some(({id}) => id === board.id));
  await rejected(await f.request(f.viewer, route, 'DELETE'), 403, 'FORBIDDEN');
  await response(await f.request(f.member, route, 'DELETE'), 204);
  await rejected(await f.request(f.member, route), 404, 'NOT_FOUND');
});

test('parallel sprints stay independent and a sprint appears on a second matching board', async (t) => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/boards';
  const makeBoard = async (name: string) => response<Board>(await f.request(f.admin, path, 'POST', {name, kind: 'scrum'}), 201);
  const origin = await makeBoard('Комплектация первой смены');
  const other = await makeBoard('Контроль комплектации');
  const route = '/boards/' + origin.id;
  const otherRoute = '/boards/' + other.id;
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await response(await f.request(f.admin, '/admin/boards/settings', 'PATCH', {parallelSprints: true}), 200);
  const createSprint = async (name: string) => response<Sprint>(await f.request(f.member, route + '/sprints', 'POST', {name}), 201);
  const first = await createSprint('Приёмка контейнеров');
  const second = await createSprint('Маркировка накладных');
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Проверить маркировку термоконтейнера'}), 201);
  await response(await f.request(f.member, route + '/move', 'POST', {version: origin.version, issueIds: [issue.id], sprintId: first.id}), 200);
  const results = await Promise.all([first, second].map(({id}) => f.request(f.member, route + '/sprints/' + id + '/start', 'POST')));
  for (const result of results) await response(result, 200);
  assert.deepEqual((await response<Page<Sprint>>(await f.request(f.viewer, route + '/sprints?status=active'), 200)).items.map(({id}) => id), [first.id, second.id]);
  assert.deepEqual((await response<Page<Sprint>>(await f.request(f.viewer, otherRoute + '/sprints?status=active'), 200)).items.map(({id}) => id), [first.id]);
  assert.deepEqual((await response<Page<BoardIssue>>(await f.request(f.viewer, route + '/cards?sprintId=' + second.id), 200)).items, []);
  assert.equal((await response<Page<BoardIssue>>(await f.request(f.viewer, otherRoute + '/cards?sprintId=' + first.id), 200)).items[0]?.id, issue.id);
  const sprintPath = otherRoute + '/sprints/' + first.id;
  await rejected(await f.request(f.viewer, sprintPath, 'DELETE'), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, sprintPath, 'DELETE'), 409, 'SPRINT_ACTIVE');
  await rejected(await f.request(f.member, otherRoute + '/sprints/' + second.id, 'DELETE'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, otherRoute + '/sprints/мусор', 'DELETE'), 400, 'INVALID_INPUT');
  await response(await f.request(f.member, sprintPath + '/complete', 'POST', {nextSprintId: null}), 200);
  await response(await f.request(f.member, route + '/sprints/' + first.id, 'DELETE'), 204);
  await rejected(await f.request(f.member, route + '/sprints/' + first.id, 'DELETE'), 404, 'NOT_FOUND');
  assert.deepEqual((await response<Page<Sprint>>(await f.request(f.member, route + '/sprints?status=active'), 200)).items.map(({id}) => id), [second.id]);
});

test('Scrum overview follows a subtask moved to another project within the same sprint', async t => {
  const f = await issueFixture(t);
  const warehouse = await f.project('WARE');
  const {id: filterId} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Погрузка и склад', q: 'project in (SHIP, WARE)', share: {kind: 'all'},
  }), 201);
  const makeBoard = async (project: string, name: string, filterId?: string) =>
    response<Board>(await f.request(f.admin, '/projects/' + project + '/boards', 'POST', {name, kind: 'scrum', filterId}), 201);
  const origin = await makeBoard(f.main.id, 'Общий выезд', filterId);
  const shipping = await makeBoard(f.main.id, 'Погрузочная площадка');
  const destination = await makeBoard(warehouse.id, 'Склад назначения');
  const route = '/boards/' + origin.id;
  const create = async (project: string, title: string, parentId?: string, typeId?: string) =>
    response<Issue>(await f.request(f.admin, '/projects/' + project + '/issues', 'POST', {title, parentId, typeId}), 201);
  const subtaskType = async (project: string) => {
    const options = await response<IssueOptions>(await f.request(f.admin, '/projects/' + project + '/issue-options'), 200);
    return options.types.find(type => type.subtask)!.id;
  };
  const outgoing = await create(f.main.id, 'Подготовить дальний рейс');
  const incoming = await create(warehouse.id, 'Принять груз на дальнем складе');
  const check = await create(f.main.id, 'Проверить пломбы перед выездом', outgoing.id, await subtaskType(f.main.id));
  const sprint = await response<Sprint>(await f.request(f.admin, route + '/sprints', 'POST', {name: 'Дальняя смена'}), 201);
  await response(await f.request(f.admin, route + '/move', 'POST', {
    version: origin.version, issueIds: [outgoing.id,incoming.id], sprintId: sprint.id,
  }), 200);
  await response(await f.request(f.admin, route + '/sprints/' + sprint.id + '/start', 'POST'), 200);

  const count = async (board: Board, selectSprint = false) => {
    const overview = await response<BoardOverview>(await f.request(f.admin,
      '/boards/' + board.id + '/overview' + (selectSprint ? '?sprintId=' + sprint.id : '')), 200);
    return overview.columns.reduce((total, column) => total + column.count, 0);
  };
  assert.equal(await count(shipping), 2);
  assert.equal(await count(destination), 1);
  await response(await f.request(f.admin, '/issues/' + check.key + '/move', 'POST', {
    projectId: warehouse.id, parentId: incoming.id, typeId: await subtaskType(warehouse.id),
  }), 200);
  assert.equal(await count(shipping), 1);
  assert.equal(await count(destination), 2);
  assert.equal(await count(destination, true), 2);
  const {rows} = await f.db.pool.query(
    'SELECT project_id FROM board_sprint_history WHERE sprint_id=$1 AND issue_id=$2 AND left_at IS NULL', [sprint.id, check.id],
  );
  assert.deepEqual(rows, [{project_id: f.main.id}], 'the historical entry retains its original project');
});

test('deleting the saved filter keeps the board private and permits a board administrator to repair it', async t => {
  const f = await issueFixture(t);
  const mkFilter = async (name: string) => response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name, q: 'project = SHIP', share: {kind: 'all'},
  }), 201);
  const original = await mkFilter('Сверка возвратов');
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Возвраты поставщиков', kind: 'kanban', filterId: original.id,
  }), 201);
  const path = '/boards/' + board.id;
  await response(await f.request(f.admin, '/query/filters/' + original.id, 'DELETE'), 204);
  await rejected(await f.request(f.viewer, path), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, path + '/cards'), 404, 'NOT_FOUND');
  const stale = await response<Board>(await f.request(f.admin, path), 200);
  assert.equal(stale.filterMissing, true);
  assert.ok((await response<Page<Board>>(await f.request(f.admin, '/boards'), 200)).items.some(({id}) => id === board.id));
  const resolve = await mkFilter('Сверка возвратных накладных');
  const patch = {name: stale.name, version: stale.version, filterId: resolve.id, swimlanes: stale.swimlanes, columns: stale.columns};
  const repaired = await response<Board>(await f.request(f.admin, path, 'PATCH', patch), 200);
  assert.equal(repaired.filterMissing, false);
  assert.equal(repaired.filterId, resolve.id);
  await response(await f.request(f.viewer, path + '/cards'), 200);
});

test('group administration grants configuration access and concurrent settings reject a stale version', async t => {
  const f = await issueFixture(t);
  const route = '/projects/' + f.main.id + '/boards';
  const {rows: [group]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_groups(name) VALUES ('Бригадиры приёмки') RETURNING id",
  );
  assert.ok(group);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)', [group.id, f.member.id]);
  const board = await response<Board>(await f.request(f.admin, route, 'POST', {
    name: 'Сверка документов', kind: 'kanban', administratorGroupIds: [group.id],
  }), 201);
  const path = '/boards/' + board.id;
  const candidates = path + '/administrator-candidates?kind=group&q=' + encodeURIComponent('Бригадиры');
  await rejected(await f.request(f.viewer, candidates), 403, 'FORBIDDEN');
  assert.deepEqual((await response<Page<{id: string; name: string}>>(await f.request(f.member, candidates), 200)).items,
    [{id: group.id, name: 'Бригадиры приёмки'}]);
  const patches = ['Сверка накладных', 'Пересчёт накладных'].map(name => f.request(f.member, path, 'PATCH', {
    version: board.version, name, swimlanes: board.swimlanes, columns: board.columns,
  }));
  const results = await Promise.all(patches);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  await rejected(results.find(result => result.status === 409)!, 409, 'BOARD_VERSION_CONFLICT');
  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2', [group.id, f.member.id]);
  await rejected(await f.request(f.member, path, 'DELETE'), 403, 'FORBIDDEN');
  const {rows: [audit]} = await f.db.pool.query<{count: number}>(
    "SELECT count(*)::int AS count FROM audit_entries WHERE action='board.configure' AND project_id=$1 AND object_id=$2 AND method='PATCH'",
    [f.main.id, board.id],
  );
  assert.equal(audit?.count, 1, 'Only the authorized successful configuration is audited');
});

test('a published saved filter keeps board cards and aggregates within its public project scope', async t => {
  const f = await issueFixture(t);
  const second = await f.project('RAIL');
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  const first = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Номер открытой накладной'}), 201);
  await response(await f.request(f.admin, '/projects/' + second.id + '/issues', 'POST', {title: 'Сверить закрытый архив поездов'}), 201);
  const filter = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Публикация для перевозчика', q: '', share: {kind: 'public', id: f.main.id},
  }), 201);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Накладные перевозчику', kind: 'kanban', filterId: filter.id,
  }), 201);
  const path = '/boards/' + board.id;
  const items = await response<Page<BoardIssue>>(await f.request(f.admin, path + '/cards'), 200);
  assert.deepEqual(items.items.map(({id}) => id), [first.id]);
  const counts = await response<{columns: {count: number}[]}>(await f.request(f.admin, path + '/overview'), 200);
  assert.equal(counts.columns.reduce((sum, {count}) => sum + count, 0), 1);
  await response(await f.request(f.admin, '/query/filters/' + filter.id, 'PATCH', {share: {kind: 'all'}}), 200);
  assert.equal((await response<Page<BoardIssue>>(await f.request(f.admin, path + '/cards'), 200)).items.length, 2);
});

test('rank paging finds later backlog matches when a saved filter excludes the earliest ranks', async t => {
  const f = await issueFixture(t);
  const second = await f.project('DEPOT');
  const {id: filterId} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Проверка партий', q: 'labels = "проверка-партии"', share: {kind: 'all'},
  }), 201);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Контроль поздних партий', kind: 'scrum', filterId,
  }), 201);
  for (const projectId of [f.main.id, second.id])
    await f.db.pool.query(
      `INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,labels)
       SELECT $1,n,'Накладная на партию № ' || n,t.id,s.id,p.id,$2,
         CASE WHEN n>260 THEN ARRAY['проверка-партии'] ELSE ARRAY['отгружено'] END
       FROM issue_types t JOIN issue_statuses s ON s.project_id=t.project_id AND s.is_default
       CROSS JOIN issue_priorities p CROSS JOIN generate_series(1,265) n
       WHERE t.project_id=$1 AND t.is_default AND p.is_default`, [projectId, f.admin.id],
    );
  const path = '/boards/' + board.id + '/cards?view=backlog&limit=4';
  const keys: string[] = [];
  let cursor: string | null = null;
  do {
    const page: Page<BoardIssue> = await response<Page<BoardIssue>>(
      await f.request(f.admin, path + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')), 200,
    );
    keys.push(...page.items.map(({key}) => key));
    cursor = page.nextCursor;
  } while (cursor && keys.length <= 10);
  assert.deepEqual(keys.sort(), Array.from({length: 5}, (_, index) => 261 + index)
    .flatMap(number => ['SHIP-' + number, 'DEPOT-' + number]).sort());
});

test('A text-filtered composed board preserves registered issue visibility', async t => {
  const f = await issueFixture(t);
  const visible = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Сверка маркировки коробок'}),201);
  const hidden = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Сверка маркировки контейнеров'}),201);
  const {id:filterId} = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Проверить маркировку коробок',q:'project = SHIP AND summary ~ "маркировку"',share:{kind:'all'},
  }),201);
  const board = await response<Board>(await f.request(f.admin,'/projects/' + f.main.id + '/boards','POST',{
    name:'Сверка грузов на складе',kind:'kanban',filterId,
  }),201);
  t.after(registerIssueVisibility((access,actor,deleted) => {
    const scope = defaultIssueVisibility(access,actor,deleted);
    return {sql:`SELECT * FROM (${scope.sql}) v WHERE v.id<>$${scope.values.length+1}::uuid`,values:[...scope.values,hidden.id]};
  }));
  const page = await response<Page<BoardIssue>>(await f.request(f.viewer,'/boards/' + board.id + '/cards?limit=10'),200);
  assert.deepEqual(page.items.map(({id}) => id),[visible.id]);
});

for (const route of ['directory', 'project'] as const) test('P2b project board source requires board.manage via ' + route, async t => {
  const f = await issueFixture(t);
  const path = route === 'directory' ? '/boards' : '/projects/' + f.main.id + '/boards';
  const project = route === 'directory' ? {projectId: f.main.id} : {};
  const input = {name: 'Контроль приёмки склада', kind: 'kanban', ...project};
  const {id: filterId} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Общий фильтр склада', q: 'project = "SHIP"', share: {kind: 'all'},
  }), 201);
  await rejected(await f.request(f.viewer, path, 'POST', {...input, filterId: null}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.viewer, path, 'POST', {...input, filterId: 'мусор'}), 400, 'INVALID_INPUT');
  const board = await response<Board>(await f.request(f.viewer, path, 'POST', {...input, filterId}), 201);
  const audit = await f.db.pool.query(
    "SELECT 1 FROM audit_entries WHERE action='board.configure' AND method='POST' AND actor_id=$1 AND project_id=$2 AND object_id=$3",
    [f.viewer.id, f.main.id, board.id],
  );
  assert.equal(audit.rowCount, 1);
  const settings = {name: board.name, version: board.version, swimlanes: board.swimlanes, columns: board.columns};
  const detail = '/boards/' + board.id;
  await rejected(await f.request(f.viewer, detail, 'PATCH', {...settings, filterId: null}), 403, 'FORBIDDEN');
  const stillFiltered = await response<Board>(await f.request(f.viewer, detail), 200);
  assert.equal(stillFiltered.filterId, filterId);
  const converted = await response<Board>(await f.request(f.admin, detail, 'PATCH', {...settings, filterId: null}), 200);
  assert.equal(converted.filterId, null);
  const list = await response<Page<Board>>(await f.request(f.member, '/projects/' + f.main.id + '/boards'), 200);
  assert.ok(list.items.some(({id}) => id === board.id));
});
