import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  DeliveredEvent, Issue, IssueActivityItem, IssueHistory, IssueOptions, IssueStatus, IssueSummary, Page,
} from '@taskcup/shared';
import { io } from 'socket.io-client';
import type { Transaction } from '../src/core';
import * as issues from '../src/modules/issues';
import { receivingField, receivingPoints, receivingWorkflow } from './fixtures/issue-extension';
import { issueFixture, rejected, response } from './issues-fixture';

test('workflow feature supplies the initial status and limits the available transitions', async (t) => {
  const {app, request, member, viewer, outsider, main, list, options} = await issueFixture(t);
  const config = await response<IssueOptions>(await request(member, options), 200);
  const create = () => request(member, list, 'POST', {title: 'Открыть заявку на сверку приёмки'});
  const normal = await response<Issue>(await create(), 201);
  const transitions = (key: string) => '/issues/' + key + '/transitions';
  const normalTargets = await request(member, transitions(normal.key));
  const policy = app.get(issues.IssueTransitionPolicy);
  t.mock.method(policy, 'initialStatus', receivingWorkflow.initialStatus);
  t.mock.method(policy, 'availableStatuses', receivingWorkflow.availableStatuses);
  t.mock.method(policy, 'authorize', receivingWorkflow.authorize);
  const working = config.statuses.find(({category}) => category === 'in_progress')!;
  const done = config.statuses.find(({category}) => category === 'done')!;
  const todo = config.statuses.find(({category}) => category === 'todo')!;
  const issue = await response<Issue>(await create(), 201);
  assert.equal(issue.statusId, working.id);
  assert.equal(issue.projectId, main.id);
  const route = transitions(issue.key);
  assert.deepEqual(await response<IssueStatus[]>(normalTargets, 200), [working, done]);
  assert.deepEqual(await response<IssueStatus[]>(await request(member, route), 200), [done]);
  assert.deepEqual(await response(await request(viewer, route), 200), []);
  await rejected(await request(outsider, route), 404, 'NOT_FOUND');
  await rejected(await request(member, transitions('SHIP-98765')), 404, 'NOT_FOUND');
  await rejected(await request(member, transitions('мусор')), 400, 'INVALID_INPUT');
  await rejected(await request(member, route + '?status=мусор'), 400, 'INVALID_INPUT');
  await rejected(await request(member, '/issues/' + issue.key, 'PATCH', {statusId: todo.id}), 409, 'ISSUE_TRANSITION_UNAVAILABLE');
  assert.equal((await response<Issue>(await request(member, '/issues/' + issue.key, 'PATCH', {statusId: done.id}), 200)).statusId, done.id);
  t.mock.restoreAll();
  assert.deepEqual(await response(await request(member, transitions(normal.key)), 200), [working, done]);
});

test('feature validates and stores its create field and adds it to list and card responses', async (t) => {
  const {db, request, member, viewer, outsider, list} = await issueFixture(t);
  await db.pool.query('CREATE TABLE receiving_refs(issue_id uuid PRIMARY KEY REFERENCES issues, reference text NOT NULL)');
  t.after(issues.registerIssueExtension(receivingField));
  const title = 'Принять комплект накладных';
  const extension = {receiving: {reference: 'Реестр 979 — южный склад'}};
  const issue = await response<Issue>(await request(member, list, 'POST', {title, extensions: extension}), 201);
  assert.deepEqual(issue.extensions?.receiving, extension.receiving);
  const target = '/issues/' + issue.key;
  assert.deepEqual((await response<Issue>(await request(viewer, target), 200)).extensions?.receiving, extension.receiving);
  assert.deepEqual((await response<Page<IssueSummary>>(await request(viewer, list), 200)).items[0]?.extensions?.receiving, extension.receiving);
  await rejected(await request(outsider, target), 404, 'NOT_FOUND');
  for (const extensions of [{receiving: {reference: '\u0000'}}, {receivng: {reference: 'Склад'}}])
    await rejected(await request(member, list, 'POST', {title, extensions}), 400, 'INVALID_INPUT');
  const unchanged = await response<Page<IssueSummary>>(await request(member, list), 200);
  assert.equal(unchanged.items.length, 1);
});

test('issue creation presents extensions sequentially on its transaction client', async (t) => {
  const {request, member, list} = await issueFixture(t);
  const calls: string[] = [];
  for (const name of ['firstReceivingStep', 'secondReceivingStep']) {
    t.after(issues.registerIssueExtension({
      key: name,
      async present(items, _actor, client) {
        calls.push('start:' + name);
        const {rows: [row]} = await client.query<{text: string}>('SELECT $1::text AS text FROM pg_sleep(0.01)', [name]);
        calls.push('end:' + name);
        return new Map(items.map((item) => [item.id, row?.text]));
      },
    }));
  }
  const issue = await response<Issue>(await request(member, list, 'POST', {title: 'Сверить акт приёмки с двумя реестрами'}), 201);
  assert.deepEqual(calls, ['start:firstReceivingStep', 'end:firstReceivingStep', 'start:secondReceivingStep', 'end:secondReceivingStep']);
  assert.equal(issue.extensions?.firstReceivingStep, 'firstReceivingStep');
  assert.equal(issue.extensions?.secondReceivingStep, 'secondReceivingStep');
});

test('extension PATCH validates input and permission and publishes formatted history', async (t) => {
  const {base, db, request, admin, member, viewer, outsider, list} = await issueFixture(t);
  await db.pool.query('CREATE TABLE receiving_points(issue_id uuid PRIMARY KEY REFERENCES issues, points int)');
  t.after(issues.registerIssueExtension(receivingPoints));
  t.after(issues.registerIssueExtension({key: receivingField.key, create: receivingField.create}));
  const title = 'Оценить сроки сверки накладных';
  const issue = await response<Issue>(await request(member, list, 'POST', {title, extensions: {points: 3}}), 201);
  assert.equal(issue.extensions?.points, 3);
  const target = '/issues/' + issue.key;
  const patch = (points: unknown) => ({extensions: {points}});
  const socket = io(new URL(base).origin, {
    transports: ['websocket'], reconnection: false, autoConnect: false, timeout: 2000,
    extraHeaders: {cookie: viewer.cookie, origin: 'http://taskcup.test'},
  });
  t.after(() => { socket.disconnect(); });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
    socket.connect();
  });
  assert.deepEqual(await socket.timeout(2000).emitWithAck('project.subscribe', {projectId: issue.projectId}), {ok: true});
  const received = new Promise<DeliveredEvent>((resolve) => {
    socket.on('project.event', (event: DeliveredEvent) => {
      if (event.type === 'issue.updated' && event.payload.issueId === issue.id) resolve(event);
    });
  });
  const edited = await response<Issue>(await request(admin, target, 'PATCH', patch(8)), 200);
  assert.equal(edited.extensions?.points, 8);
  assert.equal(edited.title, title);
  assert.ok(edited.updatedAt > issue.updatedAt);
  const event = await Promise.race([received, delay(5000, null, {ref: false})]);
  assert.equal(event?.type, 'issue.updated');
  assert.deepEqual(event?.payload, {
    projectId: issue.projectId, issueId: issue.id, actorId: admin.id, fields: ['points'],
  });
  await rejected(await request(member, target, 'PATCH', {...patch(13), title: 'Неавторизованная правка'}), 403, 'FORBIDDEN');
  await rejected(await request(viewer, target, 'PATCH', patch(13)), 403, 'FORBIDDEN');
  await rejected(await request(outsider, target, 'PATCH', patch(13)), 404, 'NOT_FOUND');
  await rejected(await request(member, '/issues/SHIP-900', 'PATCH', patch(13)), 404, 'NOT_FOUND');
  await rejected(await request(member, '/issues/мусор', 'PATCH', patch(13)), 400, 'INVALID_INPUT');
  for (const body of [
    patch('восемь'), patch(2.4), patch(101), {extensions: []}, {extensions: {}},
    {extensions: {unknown: 3}}, {extensions: {receiving: {reference: 'Реестр'}}},
    {...patch(13), description: 'Забыли версию'}, {...patch(13), bogus: 'мусор'},
  ]) await rejected(await request(member, target, 'PATCH', body), 400, 'INVALID_INPUT');

  const unchanged = await response<Issue>(await request(admin, target, 'PATCH', patch(8)), 200);
  assert.equal(unchanged.updatedAt, edited.updatedAt);
  assert.equal(unchanged.title, title);
  const renamed = await response<Issue>(await request(admin, target, 'PATCH', {...patch(null), title: 'Сверка завершена'}), 200);
  assert.equal(renamed.extensions?.points, null);
  assert.equal(renamed.title, 'Сверка завершена');
  const {items: history} = await response<Page<IssueHistory>>(await request(viewer, target + '/history'), 200);
  const historyFields = history.filter(({field}) => field === 'points');
  assert.deepEqual(historyFields.map(({before, after, ...entry}) => ({before, after, ...entry.display})), [
    {before: 8, after: null, labelKey: 'receiving.field.points', beforeText: '8 SP', afterText: null},
    {before: 3, after: 8, labelKey: 'receiving.field.points', beforeText: '3 SP', afterText: '8 SP'},
  ]);
  const {items: activity} = await response<Page<IssueActivityItem>>(await request(viewer, target + '/activity'), 200);
  assert.deepEqual(activity.flatMap((item) => item.kind === 'history' ? [item.history] : []), history);
  const {rows: events} = await db.pool.query(
    "SELECT payload FROM outbox_events WHERE type='issue.updated' AND payload->>'issueId'=$1 ORDER BY position",
    [issue.id],
  );
  assert.deepEqual(events.map(({payload}) => payload.fields), [['points'], ['title', 'points']]);
});

test('public history recorder honors the calling transaction', async (t) => {
  const {db, request, member, list} = await issueFixture(t);
  const issue = await response<Issue>(await request(member, list, 'POST', {title: 'Сверить данные поставщика'}), 201);
  const update = async (tx: Transaction) => {
    await tx.client.query('UPDATE issues SET due_date=$2 WHERE id=$1', [issue.id, '2027-02-19']);
    await issues.recordIssueChanges(tx, issue, member.id, [{field: 'dueDate', before: null, after: '2027-02-19'}]);
  };
  const detail = '/issues/' + issue.key;
  const snapshot = async () => ({
    issue: await response<Issue>(await request(member, detail), 200),
    history: await response<Page<IssueHistory>>(await request(member, detail + '/history'), 200),
  });
  assert.equal(typeof issues.recordIssueChanges, 'function', 'the issues module exposes the transactional recorder');
  await assert.rejects(db.transaction(async (tx) => { await update(tx); throw Error('Отмена сверки'); }), /Отмена сверки/);
  const discarded = await snapshot();
  assert.equal(discarded.issue.dueDate, null);
  assert.deepEqual(discarded.history.items, []);
  await db.transaction(update);
  const committed = await snapshot();
  assert.equal(committed.issue.dueDate, '2027-02-19');
  assert.deepEqual(committed.history.items.map(({field, before, after}) => ({field, before, after})),
    [{field: 'dueDate', before: null, after: '2027-02-19'}]);
});
