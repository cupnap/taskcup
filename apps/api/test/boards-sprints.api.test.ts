import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Board, BoardIssue, BoardMoveResult, BoardOverview, Issue, IssueOptions, Page, Sprint, SprintHistory } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

async function sprintFixture(t: TestContext) {
  const f = await issueFixture(t);
  const {rows: [board]} = await f.db.pool.query<{id: string; version: number}>(
    'SELECT id,version FROM boards WHERE project_id=$1', [f.main.id],
  );
  const boardPath = '/boards/' + board!.id;
  const path = boardPath + '/sprints';
  const create = async (name: string) => response<Sprint>(
    await f.request(f.member, path, 'POST', {name, goal: '', startDate: '2026-12-01', endDate: '2026-12-15'}), 201,
  );
  const start = (sprint: Sprint) => f.request(f.member, path + '/' + sprint.id + '/start', 'POST');
  const complete = (sprint: Sprint, nextSprintId: string | null) =>
    f.request(f.member, path + '/' + sprint.id + '/complete', 'POST', {nextSprintId});
  const requestMove = (issues: Issue[], sprintId: string | null) => f.request(f.member, boardPath + '/move', 'POST', {
    version: board!.version, issueIds: issues.map(({id}) => id), sprintId,
  });
  const createIssue = async (title: string, storyPoints: number | null) => response<Issue>(
    await f.request(f.member, f.list, 'POST', {title, extensions: {storyPoints}}), 201,
  );
  const estimate = async (issue: Issue, storyPoints: number | null) => response<Issue>(
    await f.request(f.member, '/issues/' + issue.key, 'PATCH', {extensions: {storyPoints}}), 200,
  );
  const history = (issue: Issue, person = f.member, suffix = '') => f.request(person,
    boardPath + '/sprint-history?issueId=' + issue.id + suffix);
  return {...f, board: board!, path, boardPath, create, start, complete, requestMove, createIssue, estimate, history};
}

test('Scrum sprint manage permission, date validation, pagination and one active sprint', async (t) => {
  const f = await sprintFixture(t);
  const first = await f.create('Подготовка распределительного склада');
  const second = await f.create('Первая неделя зимней приёмки');
  assert.equal(first.goal, '');
  const rename = f.path + '/' + second.id;
  const edited = await response<Sprint>(await f.request(f.member, rename, 'PATCH', {
    name: 'Контроль зимних поставок',
    goal: 'Передать смене регламент проверки термоконтейнеров. '.repeat(17).trim(),
  }), 200);
  assert.equal(edited.name, 'Контроль зимних поставок');
  assert.match(edited.goal, /термоконтейнеров/);
  const page = await response<Page<Sprint>>(await f.request(f.viewer, f.path + '?limit=1'), 200);
  assert.deepEqual(page.items.map(({id}) => id), [first.id]);
  const rest = await response<Page<Sprint>>(await f.request(f.viewer, f.path + '?limit=1&cursor=' + page.nextCursor), 200);
  assert.deepEqual(rest.items.map(({id}) => id), [second.id]);
  assert.equal(rest.nextCursor, null);
  await rejected(await f.request(f.viewer, rename, 'PATCH', {goal: ''}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, f.path), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, rename, 'PATCH', {endDate: '2026-11-29'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, rename, 'PATCH', {startDate: ['2026-11-01']}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, rename, 'PATCH', {}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, f.path + '/мусор/start', 'POST'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, f.path + '/00000000-0000-0000-0000-000000000000/start', 'POST'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, f.path + '?status=мусор'), 400, 'INVALID_INPUT');

  const [one, two] = await Promise.all([f.start(first), f.start(second)]);
  assert.deepEqual([one.status, two.status].sort((a, b) => a - b), [200,409]);
  await rejected(one.status === 409 ? one : two, 409, 'SPRINT_ALREADY_ACTIVE');
  const active = await response<Sprint>(one.status === 200 ? one : two, 200);
  assert.equal(active.status, 'active');
  assert.ok(active.startedAt);
  assert.deepEqual((await response<Page<Sprint>>(await f.request(f.viewer, f.path + '?status=active'), 200)).items, [active]);
  const recovery = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Оперативная группа доставки', kind: 'scrum',
  }), 201);
  const recoveryRoute = '/boards/' + recovery.id + '/sprints';
  const recoverySprint = await response<Sprint>(await f.request(f.member, recoveryRoute, 'POST', {
    name: 'Выдача срочных заказов',
  }), 201);
  await rejected(await f.request(f.member, f.path + '/' + recoverySprint.id + '/start', 'POST'), 404, 'NOT_FOUND');
  await response<Sprint>(await f.request(f.member, recoveryRoute + '/' + recoverySprint.id + '/start', 'POST'), 200);
});

test('starting a sprint commits its final plan with activation and burndown uses both dates', async (t) => {
  const f = await sprintFixture(t);
  const sprint = await f.create('Подготовка распределительного склада');
  const start = f.path + '/' + sprint.id + '/start';
  const fields = {
    name: 'Переучёт склада после праздничных поставок',
    goal: 'Сверить акты приёмки и распределить расхождения по сменам.',
    startDate: '2025-08-11', endDate: '2025-09-07',
  };
  const issue = await f.createIssue('Сверить количество повреждённых контейнеров', 5);
  await response(await f.requestMove([issue], sprint.id), 200);
  await rejected(await f.request(f.viewer, start, 'POST', fields), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, start, 'POST', {...fields, endDate: '2025-08-01'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, start, 'POST', {...fields, startDate: ['август']}), 400, 'INVALID_INPUT');
  assert.deepEqual((await response<Page<Sprint>>(await f.request(f.member, f.path), 200)).items, [sprint]);
  const started = await response<Sprint>(await f.request(f.member, start, 'POST', fields), 200);
  await rejected(await f.request(f.member, f.path + '/00000000-0000-0000-0000-000000000000/start', 'POST', fields), 404, 'NOT_FOUND');
  assert.deepEqual(started, {...sprint, ...fields, status: 'active', startedAt: started.startedAt});
  assert.ok(started.startedAt);
  const report = await response<{points: {at: string; remaining: number | null; ideal: number | null}[]}>(
    await f.request(f.viewer, f.boardPath + '/reports?kind=burndown&unit=points&sprintId=' + sprint.id), 200,
  );
  assert.equal(report.points[0]?.at.slice(0, 10), fields.startDate);
  assert.equal(report.points[0]?.ideal, 5);
  assert.equal(report.points[0]?.remaining, null);
  assert.equal(report.points.find(({ideal}) => ideal === 0)?.at.slice(0, 10), fields.endDate);
  assert.equal(report.points.at(-1)?.remaining, 5);
});

test('sprint completion transfers the unfinished work and records point snapshots across the backlog', async (t) => {
  const f = await sprintFixture(t);
  const first = await f.create('Приёмка зимнего оборудования');
  const next = await f.create('Инвентаризация возвратов');
  const closed = await f.createIssue('Принять отгрузку, сверить маркировку мест', 3.5);
  const open = await f.createIssue('Сверить остатки по накладным', 8);
  const late = await f.createIssue('Ночная смена: заполнить реестр возвратов', 2);
  const {statuses} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const done = statuses.find(({category}) => category === 'done')!;
  await response<Issue>(await f.request(f.member, '/issues/' + closed.key, 'PATCH', {statusId: done.id}), 200);
  await response<BoardMoveResult>(await f.requestMove([open, closed], first.id), 200);
  const planned = await response<Page<SprintHistory>>(await f.history(open), 200);
  assert.equal(planned.items[0]?.startPoints, null);
  await response<Sprint>(await f.start(first), 200);
  await response<BoardMoveResult>(await f.requestMove([late], first.id), 200);
  await f.estimate(late, null);
  await response<BoardMoveResult>(await f.requestMove([late], null), 200);
  const estimated = await f.estimate(open, 13);
  assert.equal(estimated.extensions?.sprint, first.id);
  assert.equal(estimated.extensions?.storyPoints, 13);
  await f.estimate(closed, 5);
  const finished = await response<Sprint>(await f.complete(first, next.id), 200);
  assert.equal(finished.status, 'completed');
  assert.ok(finished.completedAt);
  const {rows} = await f.db.pool.query<{id: string; sprintId: string | null}>(
    'SELECT id,board_sprint_id AS "sprintId" FROM issues WHERE id=ANY($1::uuid[])',
    [[closed.id, open.id, late.id]],
  );
  assert.deepEqual(new Map(rows.map(({id,sprintId}) => [id,sprintId])),
    new Map([[closed.id,null], [open.id,next.id], [late.id,null]]));
  const openHistory = await response<Page<SprintHistory>>(await f.history(open, f.viewer, '&limit=1'), 200);
  const firstMembership = openHistory.items[0]!;
  assert.deepEqual([firstMembership.sprintId, firstMembership.startPoints, firstMembership.endPoints], [first.id,8,13]);
  assert.ok(firstMembership.leftAt && firstMembership.leftAt >= firstMembership.enteredAt);
  const nextPage = await response<Page<SprintHistory>>(await f.history(open, f.viewer, '&cursor=' + openHistory.nextCursor), 200);
  assert.equal(nextPage.items[0]?.sprintId, next.id);
  assert.equal(nextPage.items[0]?.leftAt, null);
  assert.deepEqual((await response<Page<SprintHistory>>(await f.history(closed), 200)).items
    .map(({startPoints,endPoints}) => [startPoints,endPoints]), [[3.5,5]]);
  const lateHistory = (await response<Page<SprintHistory>>(await f.history(late), 200)).items[0]!;
  assert.ok(lateHistory.leftAt);
  assert.equal(lateHistory.startPoints, 2);
  assert.equal(lateHistory.endPoints, null);
  await response<Sprint>(await f.start(next), 200);
  await response<Sprint>(await f.complete(next, null), 200);
  const backlogMember = await f.db.pool.query<{board_sprint_id: string | null}>('SELECT board_sprint_id FROM issues WHERE id=$1', [open.id]);
  assert.equal(backlogMember.rows[0]?.board_sprint_id, null);
  const final = await response<Page<SprintHistory>>(await f.history(open), 200);
  assert.deepEqual(final.items.map(({startPoints,endPoints}) => [startPoints,endPoints]), [[8,13],[13,13]]);
  await rejected(await f.history(open, f.outsider), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, f.boardPath + '/sprint-history?issueId=мусор'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, f.boardPath + '/sprint-history?issueId=00000000-0000-0000-0000-000000000000'), 404, 'NOT_FOUND');
});

test('concurrent sprint completion and assignment never leave a task in the completed sprint', async (t) => {
  const f = await sprintFixture(t);
  const active = await f.create('Закрытие смены выдачи заказов');
  await response<Sprint>(await f.start(active), 200);
  const issue = await f.createIssue('Контейнер без подтверждения сортировочного центра', 2);
  const [finish, move] = await Promise.all([f.complete(active, null), f.requestMove([issue], active.id)]);
  await response<Sprint>(finish, 200);
  assert.ok([200,409].includes(move.status), 'Expected assignment to finish or fail cleanly: ' + await move.clone().text());
  const {rows: [row]} = await f.db.pool.query<{board_sprint_id: string | null}>('SELECT board_sprint_id FROM issues WHERE id=$1', [issue.id]);
  assert.equal(row!.board_sprint_id, null);
  const first = (await response<Page<SprintHistory>>(await f.history(issue), 200)).items[0];
  if (move.status === 200) {
    assert.equal((await response<BoardMoveResult>(move, 200)).kind, 'moved');
    assert.ok(first?.leftAt);
  } else {
    await rejected(move, 409, 'SPRINT_COMPLETED');
    assert.equal(first, undefined);
  }
  await rejected(await f.requestMove([issue], active.id), 409, 'SPRINT_COMPLETED');
});

test('sprint history distinguishes all exits, including deletion immediately before completion', async (t) => {
  const f = await sprintFixture(t);
  const current = await f.create('Последняя смена перед инвентаризацией');
  const next = await f.create('Разбор итогов инвентаризации');
  const [done, carry, remove, deleted, moved] = await Promise.all([
    f.createIssue('Сдать закрытые накладные', 5),
    f.createIssue('Дождаться результатов сверки', 8),
    f.createIssue('Вернуть несрочную работу в бэклог', null),
    f.createIssue('Удалить дубликат прямо перед закрытием', 2),
    f.createIssue('Передать заявку в другой проект', 3),
  ]);
  const options = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const doneStatus = options.statuses.find(({category}) => category === 'done')!;
  for (const issue of [done, remove, deleted])
    await response(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {statusId: doneStatus.id}), 200);
  await response(await f.requestMove([done, carry, remove, deleted, moved], current.id), 200);
  await response(await f.start(current), 200);
  await response(await f.requestMove([remove], null), 200);

  // Core has no project-move HTTP endpoint in this checkout. Exercise the database boundary.
  const destination = await f.project('AUDIT');
  await f.db.pool.query(
    `UPDATE issues SET project_id=$2,board_sprint_id=NULL,
      type_id=(SELECT id FROM issue_types WHERE project_id=$2 AND is_default),
      status_id=(SELECT id FROM issue_statuses WHERE project_id=$2 AND is_default)
     WHERE id=$1`, [moved.id, destination.id],
  );
  await response(await f.request(f.admin, '/issues/' + deleted.key, 'DELETE'), 204);
  const completed = await response<Sprint>(await f.complete(current, next.id), 200);
  const {rows} = await f.db.pool.query(
    `SELECT h.issue_id AS id,to_jsonb(h)->>'exit_outcome' AS outcome,
      to_jsonb(h)->'done_at_exit' AS done,h.left_at=s.completed_at AS "sameTime",
      h.left_at<s.completed_at AS "beforeCompletion"
     FROM board_sprint_history h JOIN board_sprints s ON s.id=h.sprint_id WHERE h.sprint_id=$1`, [current.id],
  );
  assert.deepEqual(new Map(rows.map(({id, ...row}) => [id, row])), new Map([
    [done.id, {outcome: 'done_at_completion', done: true, sameTime: true, beforeCompletion: false}],
    [carry.id, {outcome: 'carried_over', done: false, sameTime: true, beforeCompletion: false}],
    [remove.id, {outcome: 'removed', done: true, sameTime: false, beforeCompletion: true}],
    [deleted.id, {outcome: 'deleted', done: true, sameTime: false, beforeCompletion: true}],
    [moved.id, {outcome: 'moved_project', done: false, sameTime: false, beforeCompletion: true}],
  ]));
  const {items: [exit]} = await response<Page<SprintHistory>>(await f.history(done, f.viewer), 200);
  assert.deepEqual(exit && {...exit, id: undefined, enteredAt: undefined}, {
    id: undefined, enteredAt: undefined, sprintId: current.id, issueId: done.id,
    leftAt: completed.completedAt, startPoints: 5, endPoints: 5, exitOutcome: 'done_at_completion', doneAtExit: true, subtask: false,
  });
});

test('subtasks inherit sprint membership, nest under backlog parents, and leave with their parent', async (t) => {
  const f = await sprintFixture(t);
  const first = await f.create('Калибровка оборудования');
  const next = await f.create('Подготовка ко второй смене');
  const {types, statuses} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const epic = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Модернизация линии приёмки', typeId: types.find(({epic}) => epic)!.id,
  }), 201);
  const parent = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Настроить сканеры на линии приёмки', parentId: epic.id, extensions: {storyPoints: 8},
  }), 201);
  const child = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Проверить распознавание маркировки на термоконтейнерах',
    typeId: types.find(({subtask}) => subtask)!.id, parentId: parent.id,
    statusId: statuses.find(({category}) => category === 'in_progress')!.id,
  }), 201);
  const cards = async (query = '') =>
    (await response<Page<BoardIssue>>(await f.request(f.viewer, f.boardPath + '/cards' + query), 200)).items;
  const backlog = await cards('?view=backlog&limit=1');
  assert.deepEqual(backlog.map(({id, subtasks}) => [id, subtasks?.map((child) => child.id)]), [[parent.id, [child.id]]]);
  assert.equal((await cards('?view=backlog')).length, 1);
  await rejected(await f.requestMove([child], first.id), 400, 'SUBTASK_SPRINT_INHERITED');
  await response(await f.requestMove([parent], first.id), 200);
  await response(await f.start(first), 200);
  assert.deepEqual(new Map((await cards()).map(({id, sprintId, parentKey}) => [id, [sprintId, parentKey]])), new Map([
    [parent.id, [first.id, null]], [child.id, [first.id, parent.key]],
  ]));
  const board = await response<Board>(await f.request(f.viewer, f.boardPath), 200);
  const childColumn = board.columns.find(({statusIds}) => statusIds.includes(child.statusId))!;
  const rootColumn = board.columns.find(({statusIds}) => statusIds.includes(parent.statusId))!;
  assert.notEqual(childColumn.id, rootColumn.id);
  const epicFilter = '?epicId=' + epic.id;
  assert.deepEqual((await cards(epicFilter + '&columnId=' + childColumn.id)).map(({id, epicId, epicName}) => [id, epicId, epicName]),
    [[child.id, epic.id, epic.title]]);
  assert.deepEqual(await cards('?epicId=none'), []);
  const overview = await response<BoardOverview>(await f.request(f.viewer, f.boardPath + '/overview' + epicFilter), 200);
  assert.equal(overview.columns.find(({columnId}) => columnId === childColumn.id)?.count, 1);
  await rejected(await f.request(f.viewer, f.boardPath + '/overview?epicId=мусор'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, f.boardPath + '/overview?epicId=00000000-0000-0000-0000-000000000000'), 404, 'NOT_FOUND');
  const details = await response<Issue>(await f.request(f.viewer, '/issues/' + child.key), 200);
  assert.equal(details.extensions?.sprint, first.id);
  const {rows: [raw]} = await f.db.pool.query('SELECT board_sprint_id FROM issues WHERE id=$1', [child.id]);
  assert.equal(raw?.board_sprint_id, null);
  await response(await f.complete(first, next.id), 200);
  const [carried] = await cards('?view=backlog&sprintId=' + next.id);
  assert.equal(carried?.id, parent.id);
  assert.deepEqual(carried?.subtasks?.map(({id, sprintId}) => [id, sprintId]), [[child.id, next.id]]);
  const {items: [childExit, childEntry]} = await response<Page<SprintHistory>>(await f.history(child), 200);
  assert.equal(childExit?.exitOutcome, 'carried_over');
  assert.equal(childEntry?.sprintId, next.id);
});

test('sprint history identifies subtasks so only standard issues count toward commitment and completion', async (t) => {
  const f = await sprintFixture(t);
  const sprint = await f.create('Обновление линии выдачи');
  const parent = await f.createIssue('Перенастроить автоматы выдачи заказов', 5);
  const {types, statuses} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const child = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Откалибровать датчик дверцы в автомате № 12',
    typeId: types.find(({subtask}) => subtask)!.id, parentId: parent.id, extensions: {storyPoints: 1},
  }), 201);
  await response(await f.requestMove([parent], sprint.id), 200);
  await response(await f.start(sprint), 200);
  for (const issue of [child, parent]) {
    await response(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {
      statusId: statuses.find(({category}) => category === 'done')!.id,
    }), 200);
  }
  await response(await f.complete(sprint, null), 200);
  await response(await f.request(f.member, '/issues/' + child.key, 'PATCH', {
    typeId: parent.type.id, parentId: null,
  }), 200);
  const closed = await Promise.all([parent, child].map(async (issue) =>
    (await response<Page<SprintHistory>>(await f.history(issue, f.viewer), 200)).items[0]!));
  const standard = closed.filter(({subtask}) => !subtask);
  assert.equal(standard.reduce((sum, row) => sum + (row.startPoints ?? 0), 0), 5, 'Sprint commitment');
  assert.equal(standard.filter(({exitOutcome}) => exitOutcome === 'done_at_completion')
    .reduce((sum, row) => sum + (row.endPoints ?? 0), 0), 5, 'Completed points');
  assert.deepEqual(closed.map(({subtask, startPoints, endPoints}) => [subtask, startPoints, endPoints]),
    [[false, 5, 5], [true, 1, 1]]);
});
