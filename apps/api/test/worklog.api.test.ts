import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

type Worklog = {id: string; seconds: number; comment: string; author: {id: string}};
const start = '2026-11-23T08:30:00.000Z';
const log = (seconds: number, comment = 'Сверка накладных и актов приёмки') => ({startedAt: start, seconds, comment});

test('time estimates, worklog adjustments and concurrent mutations stay consistent', async t => {
  const {request, list, member, admin, viewer, outsider} = await issueFixture(t);
  const issue = await response<Issue>(await request(member, list, 'POST', {title: 'Сверить закрывающие документы'}), 201);
  const card = '/issues/' + issue.key;
  const path = card + '/worklogs';
  const set = (originalEstimate: unknown) => ({extensions: {originalEstimate}});
  const saved = await response<Issue>(await request(member, card, 'PATCH', set('1d 2h')), 200);
  assert.equal(saved.extensions?.originalEstimate, 36000);
  assert.equal(saved.extensions?.remainingEstimate, 36000);
  await rejected(await request(viewer, card, 'PATCH', set('9h')), 403, 'FORBIDDEN');
  await rejected(await request(member, card, 'PATCH', set('3 миллиона часов')), 400, 'INVALID_INPUT');

  const [first, second] = await Promise.all([3600, 7200].map(async seconds =>
    response<Worklog>(await request(member, path, 'POST', log(seconds)), 201)));
  assert.equal(first?.author.id, member.id);
  const cardFields = async () => (await response<Issue>(await request(viewer, card), 200)).extensions!;
  assert.equal((await cardFields()).remainingEstimate, 25200);
  assert.equal((await cardFields()).timeSpent, 10800);
  assert.equal((await cardFields()).workRatio, 30);
  const one = path + '/' + first?.id;
  const two = path + '/' + second?.id;
  await response(await request(member, one, 'PATCH', {seconds: 5400}), 200);
  assert.equal((await cardFields()).remainingEstimate, 23400);
  await response(await request(admin, two, 'DELETE', {adjustment: {mode: 'manual', seconds: 1800}}), 204);
  assert.equal((await cardFields()).remainingEstimate, 25200);
  await response(await request(member, one, 'DELETE', {adjustment: {mode: 'leave'}}), 204);
  assert.equal((await cardFields()).remainingEstimate, 25200);
  assert.equal((await cardFields()).timeSpent, 0);
  const {items} = await response<Page<{field: string}>>(await request(viewer, card + '/history'), 200);
  assert.ok(items.some(item => item.field === 'originalEstimate'));
  await rejected(await request(viewer, path, 'POST', log(900)), 403, 'FORBIDDEN');
  await rejected(await request(outsider, path), 404, 'NOT_FOUND');
  await rejected(await request(member, '/issues/SHIP-99999/worklogs'), 404, 'NOT_FOUND');
  await rejected(await request(member, path, 'POST', {...log(0), startedAt: 'yesterday'}), 400, 'INVALID_INPUT');
  await rejected(await request(member, path + '/invalid'), 400, 'INVALID_INPUT');
});

test('worklog visibility controls direct reads, mutation, time totals and pagination', async t => {
  const {request, list, member, admin, viewer, db} = await issueFixture(t);
  const issue = await response<Issue>(await request(member, list, 'POST', {
    title: 'Подготовить доступ к складской системе', extensions: {originalEstimate: '1d'},
  }), 201);
  const card = '/issues/' + issue.key;
  const path = card + '/worklogs';
  const restricted = await response<Worklog>(await request(member, path, 'POST', {
    ...log(7200, 'Закрытая сверка — Детали доступа'), visibility: {kind: 'role', id: 'member'},
  }), 201);
  const publicLog = await response<Worklog>(await request(admin, path, 'POST', log(3600)), 201);
  const page = async (actor: typeof member, query = '') => response<Page<Worklog>>(await request(actor, path + query), 200);
  assert.deepEqual((await page(viewer)).items.map(row => row.id), [publicLog.id]);
  assert.equal((await page(member)).items.length, 2);
  const first = await page(member, '?limit=1');
  assert.ok(first.nextCursor);
  const second = await page(member, '?limit=1&cursor=' + first.nextCursor);
  assert.notEqual(first.items[0]?.id, second.items[0]?.id);
  assert.equal(second.nextCursor, null);
  const hidden = path + '/' + restricted.id;
  await rejected(await request(viewer, hidden), 404, 'NOT_FOUND');
  await rejected(await request(admin, hidden, 'DELETE'), 404, 'NOT_FOUND');
  await rejected(await request(member, path + '/' + publicLog.id, 'PATCH', {seconds: 60}), 403, 'FORBIDDEN');
  assert.equal((await response<Issue>(await request(viewer, card), 200)).extensions?.timeSpent, 10800);
  assert.equal((await response<Issue>(await request(member, card), 200)).extensions?.timeSpent, 10800);
  assert.equal((await response<Issue>(await request(viewer, card), 200)).extensions?.remainingEstimate, 18000);
  const {rows} = await db.pool.query<{payload: Record<string, unknown>}>(
    "SELECT payload FROM outbox_events WHERE type='worklog.created' AND payload->>'issueId'=$1", [issue.id],
  );
  assert.deepEqual(rows.map(({payload}) => payload.worklogId), [publicLog.id]);
  assert.ok(!JSON.stringify(rows).includes('накладных'));
});

test('working hours, default unit and disablement are audited and preserve saved seconds', async t => {
  const {request, list, member, admin, db} = await issueFixture(t);
  await db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [admin.id]);
  const path = '/worklog/settings';
  const settings = {enabled: true, hoursPerDay: 7.5, daysPerWeek: 4.5, format: 'hours', defaultUnit: 'day'};
  await rejected(await request(member, path, 'PUT', settings), 403, 'FORBIDDEN');
  assert.deepEqual(await response(await request(admin, path, 'PUT', settings), 200), settings);
  assert.deepEqual(await response(await request(member, path), 200), settings);
  const issue = await response<Issue>(await request(member, list, 'POST', {
    title: 'Подготовить логистический прогноз', extensions: {originalEstimate: '1w 2d 30m'},
  }), 201);
  assert.equal(issue.extensions?.originalEstimate, 177300);
  const card = '/issues/' + issue.key;
  await response(await request(admin, path, 'PUT', {...settings, enabled: false}), 200);
  await rejected(await request(member, card + '/worklogs', 'POST', log(3600)), 409, 'WORKLOG_DISABLED');
  assert.equal((await response<Issue>(await request(member, card), 200)).extensions?.originalEstimate, 177300);
  await rejected(await request(admin, path, 'PUT', {...settings, hoursPerDay: 25}), 400, 'INVALID_INPUT');
  const {rows: [audit]} = await db.pool.query<{count: number}>(
    "SELECT count(*)::int AS count FROM audit_entries WHERE action='worklog.settings.manage'",
  );
  assert.equal(audit?.count, 2);
});

test('scoped tokens and a concurrent time edit and delete respect write access and settle the estimate', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Сверить карточки маршрутов', extensions: {originalEstimate: '1d'},
  }), 201);
  const card = '/issues/' + issue.key;
  const path = card + '/worklogs';
  const token = async (scope: 'read' | 'write') => (await response<{secret: string; item: {id: string}}>(
    await f.request(f.member, '/profile/tokens', 'POST', {name: 'График смен · ' + scope, scopes: [scope]}), 201,
  )).secret;
  const read = await token('read');
  const write = await token('write');
  const call = (secret: string, method: string, target: string, body?: unknown) => fetch(f.base + target, {
    method, headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  await response(await call(read, 'GET', path), 200);
  await rejected(await call(read, 'POST', path, log(60)), 403, 'FORBIDDEN');
  const entry = await response<Worklog>(await call(write, 'POST', path, log(3600)), 201);
  const target = path + '/' + entry.id;
  const [edit, drop] = await Promise.all([
    call(write, 'PATCH', target, {seconds: 7200}),
    call(write, 'DELETE', target),
  ]);
  if (edit.status === 200) await response<Worklog>(edit, 200);
  else await rejected(edit, 404, 'NOT_FOUND');
  await response(drop, 204);
  assert.equal((await response<Issue>(await f.request(f.viewer, card), 200)).extensions?.remainingEstimate, 28800);
  await rejected(await call(read, 'GET', target), 404, 'NOT_FOUND');
  assert.deepEqual((await response<Page<Worklog>>(await call(read, 'GET', path), 200)).items, []);
});

test('group visibility is resolved at read time and rejects a group outside the actor’s memberships', async t => {
  const f = await issueFixture(t);
  const {rows: [group]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_groups(name) VALUES('Ночная приёмка') RETURNING id",
  );
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2),($1,$3)',
    [group!.id, f.member.id, f.viewer.id]);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Проверить ночную приёмку'}), 201);
  const path = '/issues/' + issue.key + '/worklogs';
  const visibility = {kind: 'group', id: group!.id};
  const options = await response<{target: typeof visibility; name: string}[]>(await f.request(f.member, path + '/visibility-options'), 200);
  assert.ok(options.some(option => option.target.id === visibility.id && option.name === 'Ночная приёмка'));
  await rejected(await f.request(f.admin, path, 'POST', {...log(900), visibility}), 403, 'FORBIDDEN');
  const entry = await response<Worklog>(await f.request(f.member, path, 'POST', {...log(900), visibility}), 201);
  const target = path + '/' + entry.id;
  await response(await f.request(f.viewer, target), 200);
  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2', [group!.id, f.viewer.id]);
  await rejected(await f.request(f.viewer, target), 404, 'NOT_FOUND');
  assert.deepEqual((await response<Page<Worklog>>(await f.request(f.viewer, path), 200)).items, []);
  await response(await f.request(f.member, target), 200);
});
