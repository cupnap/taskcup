import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { ApiErrorBody, Board, BoardIssue, BoardMove, BoardMoveResult, Issue, Page, Sprint } from '@taskcup/shared';
import { issueFixture, rejected, response, type IssueTestUser } from './issues-fixture';

async function rankFixture(t: TestContext, titles: string[]) {
  const f = await issueFixture(t);
  const {rows: [board]} = await f.db.pool.query<{id: string; version: number}>(
    'SELECT id,version FROM boards WHERE project_id=$1', [f.main.id],
  );
  const {rows: issues} = await f.db.pool.query<{id: string}>(
    `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
     SELECT $1, seed.number, t.id, s.id, p.id, seed.title, $2
     FROM unnest($3::text[]) WITH ORDINALITY AS seed(title,number)
     JOIN issue_types t ON t.project_id=$1 AND t.is_default
     JOIN issue_statuses s ON s.project_id=$1 AND s.is_default
     JOIN issue_priorities p ON p.is_default
     ORDER BY seed.number
     RETURNING id`,
    [f.main.id, f.member.id, titles],
  );
  const path = '/boards/' + board!.id + '/move';
  const requestMove = (input: Omit<BoardMove, 'version'>, person = f.member) =>
    f.request(person, path, 'POST', {version: board!.version, ...input});
  const move = async (input: Omit<BoardMove, 'version'>, person?: IssueTestUser) => {
    const result = await response<BoardMoveResult>(await requestMove(input, person), 200);
    assert.equal(result.kind, 'moved');
    return result.items;
  };
  async function ranks() {
    const {rows} = await f.db.pool.query<{id: string; rank: string}>(
      'SELECT id,board_rank AS rank FROM issues WHERE project_id=$1 AND deleted_at IS NULL ORDER BY board_rank', [f.main.id],
    );
    assert.equal(new Set(rows.map(({rank}) => rank)).size, titles.length);
    assert.ok(rows.every(({rank}, index) => /^[0-9a-f]{24}$/.test(rank) &&
      (index === 0 || rows[index - 1]!.rank < rank)));
    return rows;
  }
  return {...f, path, requestMove, move, ranks, issueIds: issues.map(({id}) => id)};
}

test('project rank supports beginning, middle, end and bulk insertion in the existing relative order', async (t) => {
  const f = await rankFixture(t, [
    'Сверить комплект отгрузочных документов', 'Учесть задержку на северной рампе',
    'Согласовать слот разгрузки', 'Принять возврат на распределительном складе',
    'Обновить маршрут с учётом закрытия переправы', 'Передать смене журнал погрузки',
  ]);
  const [a,b,c,d,e,g] = f.issueIds as [string,string,string,string,string,string];
  const assertOrder = async (...ids: string[]) => assert.deepEqual((await f.ranks()).map(({id}) => id), ids);
  await f.move({issueIds: [e], beforeId: a});
  await assertOrder(e,a,b,c,d,g);
  await f.move({issueIds: [g], afterId: a, beforeId: b});
  await assertOrder(e,a,g,b,c,d);
  await f.move({issueIds: [e], afterId: d});
  await assertOrder(a,g,b,c,d,e);
  await f.move({issueIds: [d,b], beforeId: g});
  await assertOrder(a,b,d,g,c,e);
  await rejected(await f.requestMove({issueIds: [a]}, f.viewer), 403, 'FORBIDDEN');
  await rejected(await f.requestMove({issueIds: [a]}, f.outsider), 404, 'NOT_FOUND');
  await rejected(await f.requestMove({issueIds: [a,a]}), 400, 'INVALID_INPUT');
  await rejected(await f.requestMove({issueIds: [a], beforeId: '00000000-0000-0000-0000-000000000000'}), 404, 'NOT_FOUND');
  await rejected(await f.requestMove({issueIds: ['буквы вместо идентификатора']}), 400, 'INVALID_INPUT');
  await assertOrder(a,b,d,g,c,e);
});

test('rank-only moves preserve workflow state and reject stale status within the same column', async t => {
  const f = await issueFixture(t);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Проверка возвратов на северном складе', kind: 'kanban',
  }), 201);
  const path = '/boards/' + board.id;
  const [todo, working, ...remaining] = board.columns;
  assert.ok(todo && working);
  const configured = await response<Board>(await f.request(f.admin, path, 'PATCH', {
    name: board.name, version: board.version, swimlanes: 'none',
    columns: [{...todo, statusIds: [...todo.statusIds, ...working.statusIds]}, {...working, statusIds: []}, ...remaining],
  }), 200);
  const create = async (title: string) => response<Issue>(await f.request(f.member, f.list, 'POST', {title}), 201);
  const anchor = await create('Сверить накладную на возврат термоконтейнеров');
  const first = await create('Пересчитать контейнеры с повреждённой маркировкой');
  const second = await create('Согласовать хранение возвращённого груза');
  const rank = {
    version: configured.version, issueIds: [first.id, second.id], beforeId: anchor.id, columnId: todo.id,
    rankWithin: {statusIds: [first.statusId, second.statusId]},
  };
  const move = (body: unknown, actor = f.member) => f.request(actor, path + '/move', 'POST', body);
  const cards = async () => (await response<Page<BoardIssue>>(
    await f.request(f.member, path + '/cards?columnId=' + todo.id), 200,
  )).items;
  await rejected(await move(rank, f.viewer), 403, 'FORBIDDEN');
  for (const body of [
    {...rank, rankWithin: {statusIds: ['не статус', second.statusId]}},
    {...rank, rankWithin: {statusIds: [first.statusId]}},
    {...rank, statusId: working.statusIds[0]},
    {...rank, sprintId: null},
  ]) await rejected(await move(body), 400, 'INVALID_INPUT');
  assert.equal((await response<BoardMoveResult>(await move(rank), 200)).kind, 'moved');
  assert.deepEqual((await cards()).map(({id, statusId}) => [id, statusId]), [
    [first.id, first.statusId], [second.id, second.statusId], [anchor.id, anchor.statusId],
  ]);
  const changed = await response<Issue>(await f.request(f.admin, '/issues/' + second.key, 'PATCH', {
    statusId: working.statusIds[0],
  }), 200);
  assert.notEqual(changed.statusId, second.statusId);
  const afterChange = await cards();
  assert.equal(afterChange.find(({id}) => id === second.id)?.statusId, changed.statusId);
  const conflict = await response<ApiErrorBody>(await move({...rank, beforeId: undefined}), 409);
  assert.equal(conflict.error.code, 'BOARD_RANK_STALE');
  assert.deepEqual(Object.keys(conflict.error).sort(), ['code', 'message']);
  assert.deepEqual(await cards(), afterChange);

  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Контроль закрытого акта', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + second.key + '/security', 'PUT', {levelId: level.id}), 204);
  const hidden = await response<ApiErrorBody>(await move(rank), 404);
  const missing = await response<ApiErrorBody>(await move({...rank, issueIds: [first.id, randomUUID()]}), 404);
  assert.deepEqual(hidden, missing);
});

test('backlog rank-only moves preserve sprint membership and reject a reassigned or moved anchor', async t => {
  const f = await rankFixture(t, [
    'Принять накладные первой смены', 'Пересчитать пересорт склада', 'Оформить передачу резервной партии',
  ]);
  const [anchor, first, second] = f.issueIds as [string, string, string];
  const path = f.path.replace(/\/move$/, '');
  const firstSprint = await response<Sprint>(await f.request(f.member, path + '/sprints', 'POST', {
    name: 'Первая неделя инвентаризации',
  }), 201);
  const secondSprint = await response<Sprint>(await f.request(f.member, path + '/sprints', 'POST', {
    name: 'Вторая неделя инвентаризации',
  }), 201);
  const placed = await f.move({issueIds: [anchor, first, second], sprintId: firstSprint.id});
  const statusIds = [first, second].map(id => placed.find(item => item.id === id)!.statusId);
  const rank = {issueIds: [first, second], beforeId: anchor, rankWithin: {statusIds, sprintId: firstSprint.id}};
  const moved = await f.move(rank);
  assert.deepEqual(moved.map(({sprintId}) => sprintId), [firstSprint.id, firstSprint.id]);
  assert.deepEqual((await f.ranks()).map(({id}) => id), [first, second, anchor]);
  await f.move({issueIds: [anchor], sprintId: secondSprint.id}, f.admin);
  await rejected(await f.requestMove(rank), 409, 'RANK_ANCHORS_CHANGED');
  await f.move({issueIds: [first], sprintId: secondSprint.id}, f.admin);
  const ranks = await f.ranks();
  await rejected(await f.requestMove({...rank, beforeId: undefined}), 409, 'BOARD_RANK_STALE');
  assert.deepEqual(await f.ranks(), ranks);
});

test('200 simultaneous moves before the same anchor serialize without lost moves or duplicate ranks', async (t) => {
  const pending = Array.from({length: 200}, (_, i) => 'Согласовать отгрузку по накладной ЮФ-' + (31001 + i));
  const f = await rankFixture(t, ['Заявки прошлого месяца', 'Закреплённая передача смены', ...pending, 'Инвентаризация склада']);
  const [head, anchor, ...issueIds] = f.issueIds;
  assert.ok(head && anchor);
  const tail = issueIds.pop()!;
  const results = await Promise.allSettled(issueIds.map((id, index) =>
    f.move({issueIds: [id], beforeId: anchor}, index % 2 ? f.admin : f.member)));
  const failures = results.flatMap((result) => result.status === 'rejected' ? [String(result.reason)] : []);
  assert.equal(failures.length, 0, failures[0]);
  const {rows: events} = await f.db.pool.query<{id: string}>(
    `SELECT payload->>'issueId' AS id FROM outbox_events
      WHERE payload->>'projectId'=$1 AND type='issue.updated'
      ORDER BY position`,
    [f.main.id],
  );
  assert.equal(events.length, 200);
  assert.deepEqual(new Set(events.map(({id}) => id)), new Set(issueIds));
  assert.deepEqual((await f.ranks()).map(({id}) => id), [head, ...events.map(({id}) => id), anchor, tail]);
});

test('exhausted rank gap is rebalanced while preserving the neighbouring issue order', async (t) => {
  const unrelated = Array.from({length: 100}, (_, i) => 'Обработать объявление о комплектности ЮФ-' + (33001 + i));
  const f = await rankFixture(t, [
    'Проверить обмер первой партии', 'Проверить обмер второй партии', 'Передать заявку в бухгалтерию',
    ...unrelated, 'Подтвердить поставку до полудня',
  ]);
  const [left,right,between,...rest] = f.issueIds;
  assert.ok(left && right && between);
  const closeRank = (digit: string) => digit.padStart(24, '0');
  await f.db.pool.query(
    'UPDATE issues SET board_rank_override=CASE id WHEN $1 THEN $3 ELSE $4 END WHERE id IN ($1,$2)',
    [left, right, closeRank('1'), closeRank('3')],
  );
  const priorRanks = await f.ranks();
  const previousTail = priorRanks.at(-1);
  await f.move({issueIds: [between], afterId: left, beforeId: right});
  const rows = await f.ranks();
  assert.deepEqual(rows.map(({id}) => id), [left,between,right,...rest]);
  assert.deepEqual(rows.at(-1), previousTail, 'Unrelated ranks outside the exhausted window must remain unchanged');
  assert.ok(rows[0]!.rank !== closeRank('1') || rows[2]!.rank !== closeRank('3'), 'One or both exhausted bounds must be shifted');
  const previous = new Map(priorRanks.map(({id, rank}) => [id, rank]));
  const changed = rows.filter(({id, rank}) => id !== between && rank !== previous.get(id));
  const {rows: events} = await f.db.pool.query<{id: string}>(
    "SELECT payload->>'issueId' AS id FROM outbox_events WHERE type='board.rank.rebalanced'",
  );
  assert.deepEqual(new Set(events.map(({id}) => id)), new Set(changed.map(({id}) => id)),
    'Watching boards need the new ranks of neighbouring cards after a rebalance');
});

test('an unanchored move appends close to the last project rank and requires board.rank', async (t) => {
  const f = await rankFixture(t, [
    'Проверить состояние погрузчика', 'Перенести контроль на дневную смену', 'Подписать ведомость склада',
  ]);
  const [issueId, , previousTail] = f.issueIds;
  const body = await response<{actions: string[]}>(await f.request(f.member, '/projects/' + f.main.id), 200);
  const denied = await response<{actions: string[]}>(await f.request(f.viewer, '/projects/' + f.main.id), 200);
  await rejected(await f.requestMove({issueIds: [issueId!]}, f.viewer), 403, 'FORBIDDEN');
  await f.move({issueIds: [issueId!]});
  const ranks = await f.ranks();
  assert.deepEqual(ranks.slice(-2).map(({id}) => id), [previousTail, issueId]);
  const gap = BigInt('0x' + ranks.at(-1)!.rank) - BigInt('0x' + ranks.at(-2)!.rank);
  assert.ok(gap > 0n && gap <= 1n << 32n, 'Appending should leave a bounded gap, got ' + gap);
  assert.ok(body.actions.includes('board.rank') && !body.actions.includes('issue.rank'));
  assert.ok(!denied.actions.includes('board.rank'));
});
