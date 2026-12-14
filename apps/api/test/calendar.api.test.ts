import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {Issue, IssueHistory, Page} from '@taskcup/shared';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

type Entry = {id: string; key: string; startDate: string | null; dueDate: string | null};

test('calendar overlaps date ranges and lists work without due dates', async t => {
  const f = await issueFixture(t);
  const calendar = '/projects/' + f.main.id + '/views/calendar';
  const create = async (title: string, startDate: string | null, dueDate: string | null) =>
    response<Issue>(await f.request(f.admin, f.list, 'POST', {title, dueDate, extensions: {startDate}}), 201);
  const across = await create('Проверить лицензии от закупки до приёмки оборудования', '2027-01-29', '2027-03-02');
  const deadline = await create('Закрыть февральские накладные', null, '2027-02-28');
  const draft = await create('Провести сверку по складу без срока', '2027-02-10', null);
  const blank = await create('Уточнить вводные для инвентаризации', null, null);
  await create('Проверить маркировку в марте', null, '2027-03-01');
  const read = async (actor: IssueTestUser, suffix: string) =>
    response<Page<Entry>>(await f.request(actor, calendar + suffix), 200);
  const feb = '?from=2027-02-01&to=2027-02-28';
  const begin = await read(f.viewer, feb + '&limit=1');
  assert.deepEqual(begin.items.map(row => row.key), [across.key]);
  assert.ok(begin.nextCursor);
  const next = await read(f.viewer, feb + '&limit=1&cursor=' + begin.nextCursor);
  assert.deepEqual(next.items.map(row => row.key), [deadline.key]);
  assert.equal(next.nextCursor, null);
  assert.deepEqual((await read(f.viewer, '/unscheduled')).items.map(item => item.key), [blank.key, draft.key]);

  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Закрытая проверка документов', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + across.key + '/security', 'PUT', {levelId: level.id}), 204);
  assert.deepEqual((await read(f.viewer, feb)).items.map(item => item.key), [deadline.key]);
  assert.deepEqual((await read(f.admin, feb)).items.map(item => item.key), [across.key, deadline.key]);
  assert.deepEqual(await response(await f.request(f.outsider, calendar + feb), 404),
    await response(await f.request(f.outsider, '/projects/' + randomUUID() + '/views/calendar' + feb), 404));

  await rejected(await f.request(f.viewer, calendar + '?from=2027-02-30&to=2027-03-01'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, calendar + '?from=2027-03-01&to=2027-02-01'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, calendar + '?from=2027-02-01&to=2029-02-01'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, calendar + feb + '&cursor=broken'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, calendar + '?from=2027-02-01&to=2027-03-02&cursor=' + begin.nextCursor), 400, 'INVALID_INPUT');

  const patch = {dueDate: '2027-02-14'};
  await rejected(await f.request(f.viewer, '/issues/' + draft.key, 'PATCH', patch), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, '/issues/' + across.key, 'PATCH', patch), 404, 'NOT_FOUND');
  await response(await f.request(f.member, '/issues/' + draft.key, 'PATCH', patch), 200);
  assert.deepEqual((await read(f.viewer, feb)).items.map(item => [item.key, item.startDate, item.dueDate]), [
    [draft.key, '2027-02-10', '2027-02-14'], [deadline.key, null, '2027-02-28'],
  ]);
  assert.deepEqual((await read(f.viewer, '/unscheduled')).items.map(item => item.key), [blank.key]);
});

test('calendar writes compare the locked schedule and never recreate stale or hidden work', async t => {
  const f = await issueFixture(t);
  const dates = {startDate: '2027-02-10', dueDate: '2027-02-20'};
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Согласовать даты перевозки лабораторных приборов',
    dueDate: dates.dueDate, extensions: {startDate: dates.startDate},
  }), 201);
  const path = '/projects/' + f.main.id + '/views/calendar/' + issue.key + '/dates';
  const change = (actor: IssueTestUser, patch: Partial<typeof dates>) =>
    f.request(actor, path, 'PATCH', {expected: dates, ...patch});
  await rejected(await change(f.viewer, {dueDate: '2027-02-18'}), 403, 'FORBIDDEN');
  await rejected(await change(f.outsider, {dueDate: '2027-02-18'}), 404, 'NOT_FOUND');
  await rejected(await change(f.member, {startDate: '2027-02-21'}), 400, 'INVALID_INPUT');
  await rejected(await change(f.member, {dueDate: '2027-02-31'}), 400, 'INVALID_INPUT');
  const {secret} = await response<{secret: string}>(await f.request(f.member, '/profile/tokens', 'POST', {
    name: 'Только чтение календаря', scopes: ['read'],
  }), 201);
  const headers = {authorization: 'Bearer ' + secret, 'content-type': 'application/json'};
  const calendar = path.slice(0, path.lastIndexOf('/' + issue.key));
  const viaToken = await response<Page<Entry>>(await fetch(f.base + calendar + '?from=2027-02-01&to=2027-02-28', {headers}), 200);
  assert.equal(viaToken.items[0]?.key, issue.key);
  await rejected(await fetch(f.base + path, {headers, method: 'PATCH',
    body: JSON.stringify({expected: dates, dueDate: '2027-02-18'})}), 403, 'FORBIDDEN');
  const outcomes = await Promise.all([
    change(f.member, {startDate: '2027-02-16'}),
    change(f.member, {dueDate: '2027-02-14'}),
  ]);
  assert.deepEqual(outcomes.map(result => result.status).sort((a, b) => a - b), [204, 409]);
  await rejected(outcomes.find(result => result.status === 409)!, 409, 'ISSUE_EDIT_STALE');
  const current = await response<Issue>(await f.request(f.admin, '/issues/' + issue.key), 200);
  const start = current.extensions?.startDate;
  assert.equal(typeof start, 'string');
  assert.ok(current.dueDate && String(start) <= current.dueDate);
  const history = await response<Page<IssueHistory>>(await f.request(f.viewer, '/issues/' + issue.key + '/history'), 200);
  assert.equal(history.items.filter(item => item.field === 'startDate' || item.field === 'dueDate').length, 1);
  await rejected(await change(f.member, {dueDate: '2027-02-22'}), 409, 'ISSUE_EDIT_STALE');
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Закрытый журнал перевозок', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + issue.key + '/security', 'PUT', {levelId: level.id}), 204);
  await rejected(await change(f.member, {dueDate: '2027-02-22'}), 404, 'NOT_FOUND');
});

test('a calendar move uses the one stale-edit error and still ignores parallel edits of other fields', async t => {
  const f = await issueFixture(t);
  const dates = {startDate: '2027-03-01', dueDate: '2027-03-05'};
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Сверить график отгрузки', dueDate: dates.dueDate, extensions: {startDate: dates.startDate},
  }), 201);
  const opened = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
  const move = (expected: typeof dates, dueDate: string) => f.request(f.member,
    '/projects/' + f.main.id + '/views/calendar/' + issue.key + '/dates', 'PATCH', {expected, dueDate});
  await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {title: 'Сверить график отгрузки на март'}), 200);
  await response(await move(dates, '2027-03-06'), 204);
  const staleIssue = await response<{error: {code: string; message: string}}>(await f.request(f.member, '/issues/' + issue.key, 'PATCH',
    {dueDate: '2027-03-09', expected: {projectId: f.main.id, version: opened.version}}), 409);
  const staleCalendar = await response<{error: {code: string; message: string}}>(await move(dates, '2027-03-07'), 409);
  assert.deepEqual(staleCalendar, staleIssue);
  assert.equal(staleCalendar.error.code, 'ISSUE_EDIT_STALE');
  const current = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
  assert.deepEqual([current.title, current.dueDate], ['Сверить график отгрузки на март', '2027-03-06']);
});
