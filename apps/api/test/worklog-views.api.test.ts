import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Board, BoardIssue, Issue, IssueOptions, Page, QueryIssue, Worklog} from '@taskcup/shared';
import {allowViewerAssignment, issueFixture, rejected, response} from './issues-fixture';

const startedAt = '2026-11-25T21:30:00Z';
const privateText = 'Закрытая закупка: запасной комплект 100%_север';
const publicText = 'Сверил документы на отправку';

test('activity interleaves visible worklogs using a shared keyset and keeps history and comments separate', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Оформить складские документы', extensions: {originalEstimate: '1d'},
  }), 201);
  const card = '/issues/' + issue.key;
  await response(await f.request(f.member, card + '/comments', 'POST', {body: 'Уточнили список накладных'}), 201);
  const open = await response<Worklog>(await f.request(f.member, card + '/worklogs', 'POST', {
    seconds: '1h 30m', startedAt, comment: publicText,
  }), 201);
  const restricted = await response<Worklog>(await f.request(f.member, card + '/worklogs', 'POST', {
    seconds: '2h', startedAt, comment: privateText, visibility: {kind: 'role', id: 'member'},
  }), 201);
  type Row = {id: string; kind: string; worklog?: Worklog};
  const activity = async (query: string, actor = f.viewer) =>
    response<Page<Row>>(await f.request(actor, card + '/activity?' + query), 200);
  const first = await activity('limit=1');
  assert.equal(first.items[0]?.kind, 'history');
  assert.ok(first.nextCursor);
  const next = await activity('limit=1&cursor=' + first.nextCursor);
  assert.equal(next.items[0]?.kind, 'worklog');
  assert.equal(next.items[0].id, open.id);
  assert.equal(next.items[0].worklog?.canEdit, false);
  assert.deepEqual((await activity('kind=worklog', f.member)).items.map(({id}) => id), [restricted.id, open.id]);
  assert.deepEqual((await activity('kind=worklog')).items.map(({id}) => id), [open.id]);
  assert.ok((await activity('kind=comments')).items.every(({kind}) => kind === 'comment'));
  assert.ok((await activity('kind=history')).items.every(({kind}) => kind === 'history'));
  await rejected(await f.request(f.outsider, card + '/activity?kind=worklog'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, card + '/activity?kind=not-a-kind'), 400, 'INVALID_INPUT');
});

test('TQL filters, orders and projects estimates and searches worklogs without leaking restricted values', async t => {
  const f = await issueFixture(t);
  const request = async (q: string, actor = f.viewer, columns?: string) => {
    const params = new URLSearchParams({q, ...(columns && {columns})});
    return f.request(actor, '/query/search?' + params);
  };
  const matches = async (q: string, actor = f.viewer, columns?: string) =>
    (await response<{items: QueryIssue[]}>(await request('project = SHIP AND (' + q.replace(/ ORDER BY .*/, '') + ')' +
      (q.match(/ ORDER BY .*/)?.[0] ?? ''), actor, columns), 200)).items;
  const create = async (title: string, originalEstimate: string) => response<Issue>(
    await f.request(f.member, f.list, 'POST', {title, extensions: {originalEstimate}}), 201,
  );
  const picked = await create('Учесть время подбора коробов', '2d');
  const checked = await create('Проверить упаковку товара', '2h');
  await response(await f.request(f.member, '/issues/' + picked.key + '/worklogs', 'POST', {
    seconds: '2h', startedAt, comment: privateText, visibility: {kind: 'role', id: 'member'},
  }), 201);
  await response(await f.request(f.admin, '/issues/' + checked.key + '/worklogs', 'POST', {
    seconds: '1h', startedAt: '2026-11-24T07:00:00Z', comment: publicText,
  }), 201);
  assert.deepEqual((await matches('originalEstimate >= 2h ORDER BY remainingEstimate ASC')).map(i => i.key), [checked.key, picked.key]);
  assert.deepEqual((await matches('workRatio = 50 AND timeSpent = 1h')).map(i => i.key), [checked.key]);
  assert.deepEqual((await matches('timeSpent = 2h', f.member)).map(i => i.key), [picked.key]);
  assert.deepEqual((await matches('timeSpent = 2h')).map(i => i.key), [picked.key]);
  assert.deepEqual((await matches('worklogAuthor = currentUser()', f.member)).map(i => i.key), [picked.key]);
  assert.deepEqual(await matches('worklogAuthor = "' + f.member.id + '"'), []);
  assert.deepEqual((await matches('worklogDate = "2026-11-25"', f.member)).map(i => i.key), [picked.key]);
  assert.deepEqual(await matches('worklogDate = "2026-11-25"'), []);
  await f.db.pool.query("UPDATE users SET time_zone='Asia/Tokyo' WHERE id=$1", [f.member.id]);
  assert.deepEqual(await matches('worklogDate = "2026-11-25"', f.member), []);
  assert.deepEqual((await matches('worklogDate = "2026-11-26"', f.member)).map(i => i.key), [picked.key]);
  assert.deepEqual((await matches('worklogComment ~ "100%_север"', f.member)).map(i => i.key), [picked.key]);
  assert.deepEqual(await matches('worklogComment ~ "100%_север"'), []);
  assert.deepEqual((await matches('originalEstimate >= 2h ORDER BY worklogDate DESC NULLS LAST')).map(i => i.key),
    [checked.key, picked.key]);
  assert.deepEqual((await matches('(worklogDate IS EMPTY OR NOT worklogDate < "2026-11-25") ORDER BY worklogDate')).map(i => i.id),
    [picked.id]);
  assert.deepEqual((await matches('(timeSpent IS EMPTY OR NOT timeSpent < 2h) ORDER BY timeSpent')).map(i => i.id),
    [picked.id]);
  const journalPage = async (cursor?: string) => response<Page<QueryIssue>>(await f.request(f.viewer, '/query/search?' +
    new URLSearchParams({
      q: 'project = SHIP ORDER BY worklogComment DESC NULLS FIRST, worklogAuthor ASC',
      columns: 'worklogComment,worklogAuthor', limit: '1', ...(cursor && {cursor}),
    })), 200);
  const journalFirst = await journalPage();
  assert.equal(journalFirst.items[0]?.id, picked.id);
  assert.deepEqual(journalFirst.items[0]?.values, {worklogComment: null, worklogAuthor: null});
  assert.ok(journalFirst.nextCursor);
  const journalNext = await journalPage(journalFirst.nextCursor);
  assert.equal(journalNext.items[0]?.id, checked.id);
  assert.equal(journalNext.items[0]?.values?.worklogComment, publicText);
  assert.equal(journalNext.nextCursor, null);
  const row = (await matches('key = "' + checked.key + '"', f.viewer, 'originalEstimate,remainingEstimate,timeSpent,workRatio'))[0];
  assert.deepEqual(row?.values, {originalEstimate: 7200, remainingEstimate: 3600, timeSpent: 3600, workRatio: 50});
  for (const query of ['originalEstimate >= "много часов"', 'worklogDate = "2026-02-30"', 'worklogAuthor ~ "Ведущий"',
    'worklogComment IS EMPTY OR NOT worklogComment ~ "Фасовка"'])
    await rejected(await request(query), 400, 'TQL_INVALID');

  const addEntry = async (key: string, date: string, restricted = false) =>
    response(await f.request(f.member, '/issues/' + key + '/worklogs', 'POST', {
      seconds: '10m', startedAt: date, ...(restricted && {visibility: {kind: 'role', id: 'member'}}),
    }), 201);
  await addEntry(picked.key, '2026-11-24T02:00:00Z');
  await addEntry(picked.key, '2026-11-27T06:00:00Z');
  await addEntry(checked.key, '2026-11-28T06:00:00Z', true);
  const byLatest = 'worklogDate = "2026-11-24" ORDER BY worklogDate ASC';
  assert.deepEqual((await matches(byLatest)).map(i => i.key), [checked.key, picked.key]);
  assert.deepEqual((await matches(byLatest, f.member)).map(i => i.key), [picked.key, checked.key]);
});

test('Σ fields, TQL and board projections exclude hidden subtasks', async t => {
  const f = await issueFixture(t);
  const config = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  await allowViewerAssignment(f.db);
  const parent = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Отгрузка контейнеров', assigneeId: f.viewer.id, extensions: {originalEstimate: '3h'},
  }), 201);
  const make = async (title: string, estimate: string, assigneeId?: string) =>
    response<Issue>(await f.request(f.admin, f.list, 'POST', {
      title, parentId: parent.id, typeId: config.types.find(type => type.subtask)?.id,
      assigneeId, extensions: {originalEstimate: estimate},
    }), 201);
  const open = await make('Проверить видимые пломбы', '4h', f.viewer.id);
  const limited = await make('Подписать закрытый реестр', '10h');
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=ARRAY['role:admin','role:member','assignee'] WHERE action='issue.view'",
  );
  await response(await f.request(f.admin, '/issues/' + open.key + '/worklogs', 'POST', {seconds: '2h', startedAt}), 201);
  await response(await f.request(f.admin, '/issues/' + limited.key + '/worklogs', 'POST', {seconds: '4h', startedAt}), 201);
  const card = '/issues/' + parent.key;
  const fields = {'aggregateOriginalEstimate': 25200, 'aggregateRemainingEstimate': 18000, 'aggregateTimeSpent': 7200};
  const read = async (actor: typeof f.viewer) =>
    (await response<Issue>(await f.request(actor, card), 200)).extensions!;
  for (const [key, expected] of Object.entries(fields)) assert.equal((await read(f.viewer))[key], expected);
  assert.equal((await read(f.admin)).aggregateOriginalEstimate, 61200);

  const search = async (actor: typeof f.viewer, condition: string) => response<Page<QueryIssue>>(await f.request(actor,
    '/query/search?' + new URLSearchParams({
      q: 'key = "' + parent.key + '" AND ' + condition,
      columns: Object.keys(fields).join(','),
    })), 200);
  assert.deepEqual((await search(f.viewer, 'aggregateOriginalEstimate = 7h ORDER BY aggregateTimeSpent DESC')).items[0]?.values, fields);
  assert.deepEqual((await search(f.viewer, 'aggregateOriginalEstimate = 17h')).items, []);
  assert.equal((await search(f.admin, 'aggregateOriginalEstimate = 17h')).items[0]?.values?.aggregateTimeSpent, 21600);

  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    kind: 'kanban', name: 'Контейнеры на отгрузку',
  }), 201);
  const boardPath = '/boards/' + board.id + '/cards';
  const item = (await response<Page<BoardIssue & {timeTracking?: Record<string, number>}>>(
    await f.request(f.viewer, boardPath), 200)).items.find(({id}) => id === parent.id);
  assert.ok(item?.timeTracking);
  for (const [key, expected] of Object.entries(fields)) assert.equal(item.timeTracking[key], expected);
  await rejected(await f.request(f.outsider, boardPath), 404, 'NOT_FOUND');

  const nextParent = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Вторая машина'}), 201);
  const openPath = '/issues/' + open.key;
  const changes = await Promise.all([
    f.request(f.admin, openPath, 'PATCH', {parentId: nextParent.id}),
    f.request(f.admin, openPath + '/worklogs', 'POST', {seconds: '1h', startedAt}),
  ]);
  assert.deepEqual(changes.map(change => change.status), [200, 201]);
  const readSpent = async (issue: Issue) =>
    (await response<Issue>(await f.request(f.admin, '/issues/' + issue.key), 200)).extensions?.aggregateTimeSpent;
  assert.equal(await readSpent(parent), 14_400);
  assert.equal(await readSpent(nextParent), 10_800);
  await response(await f.request(f.admin, openPath, 'DELETE'), 204);
  assert.equal(await readSpent(nextParent), undefined);
});
