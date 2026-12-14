import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, IssueOptions, IssueStatus, WorkflowScheme} from '@taskcup/shared';
import {issueFixture, response, rejected} from './issues-fixture';

test('type workflow selects the initial status, filters rights and applies validators and post-functions atomically', async (t) => {
  const f = await issueFixture(t);
  const {types, statuses} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const [todo, working, done] = statuses;
  const type = types.find((item) => item.isDefault)!;
  const {
    rows: [row],
  } = await f.db.pool.query<{live: WorkflowScheme}>('SELECT live FROM workflow_schemes WHERE project_id=$1', [
    f.main.id,
  ]);
  const scheme = row!.live;
  scheme.workflows.push({
    ...scheme.workflows[0]!,
    id: randomUUID(),
    typeIds: [type.id],
    initialStatusId: working!.id,
    transitions: [
      {
        from: working!.id,
        to: done!.id,
        name: 'Подтвердить приёмку',
        permission: 'workflow.manage',
        onlyAuthor: true,
        requiredFields: ['description'],
        assignment: 'current',
        resolution: 'done',
        subtasksDone: true,
      },
    ],
  });
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id, scheme]);
  const issue = await response<Issue>(
    await f.request(f.admin, f.list, 'POST', {title: 'Принять проект у подрядчика'}),
    201,
  );
  assert.equal(issue.statusId, working!.id, 'the type uses its configured initial status');
  const page = '/issues/' + issue.key;
  const patch = (who: typeof f.admin, fields: unknown) => f.request(who, page, 'PATCH', fields);
  assert.deepEqual(await response(await f.request(f.member, page + '/transitions'), 200), []);
  assert.deepEqual(
    (await response<IssueStatus[]>(await f.request(f.admin, page + '/transitions'), 200)).map((s) => s.id),
    [done!.id],
  );
  await rejected(await patch(f.member, {statusId: done!.id}), 409, 'ISSUE_TRANSITION_UNAVAILABLE');
  await rejected(await patch(f.admin, {statusId: todo!.id}), 409, 'ISSUE_TRANSITION_UNAVAILABLE');
  await rejected(await patch(f.admin, {statusId: randomUUID()}), 404, 'NOT_FOUND');
  await rejected(await patch(f.admin, {statusId: done!.id}), 422, 'WORKFLOW_REQUIRED_FIELD');
  const child = await response<Issue>(
    await f.request(f.admin, f.list, 'POST', {
      title: 'Проверить замечания',
      parentId: issue.id,
      typeId: types.find((s) => s.subtask)!.id,
    }),
    201,
  );
  const screen = {description: 'Документы сверены', descriptionVersion: 1, statusId: done!.id};
  await rejected(await patch(f.admin, screen), 409, 'WORKFLOW_SUBTASKS_OPEN');
  await response(await f.request(f.admin, '/issues/' + child.key, 'PATCH', {statusId: done!.id}), 200);
  await response(await patch(f.admin, {description: screen.description, descriptionVersion: 1}), 200);
  const results = await Promise.all([1, 2].map(() => patch(f.admin, {statusId: done!.id})));
  for (const result of results) {
    const changed = await response<Issue>(result, 200);
    assert.equal(changed.assigneeId, f.admin.id);
    assert.equal(changed.extensions?.resolution, 'done');
  }
  const history = await f.db.pool.query(
    'SELECT field,count(*)::int AS n FROM issue_history WHERE issue_id=$1 GROUP BY field',
    [issue.id],
  );
  for (const name of ['statusId', 'assigneeId', 'resolution'])
    assert.equal(history.rows.find((r) => r.field === name)?.n, 1);
});

test('a matching assignee on a transition screen and post-function records one assignment', async (t) => {
  const f = await issueFixture(t);
  const {
    rows: [row],
  } = await f.db.pool.query<{live: WorkflowScheme}>('SELECT live FROM workflow_schemes WHERE project_id=$1', [
    f.main.id,
  ]);
  const scheme = row!.live;
  const done = scheme.statuses.find((s) => s.category === 'done')!;
  const edge = scheme.workflows[0]!.transitions.find((e) => e.to === done.id)!;
  edge.assignment = 'current';
  edge.permission = 'workflow.manage';
  edge.requiredFields = ['assigneeId'];
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id, scheme]);
  const issue = await response<Issue>(
    await f.request(f.member, f.list, 'POST', {title: 'Проверить маршрут поставки'}),
    201,
  );
  const path = '/issues/' + issue.key;
  const move = (who: typeof f.admin) =>
    f.request(who, path, 'PATCH', {statusId: done.id, assigneeId: who.id});
  await rejected(await move(f.member), 409, 'ISSUE_TRANSITION_UNAVAILABLE');
  const closed = await response<Issue>(await move(f.admin), 200);
  assert.equal(closed.assigneeId, f.admin.id);
  const history = await f.db.pool.query(
    "SELECT new_value FROM issue_history WHERE issue_id=$1 AND field='assigneeId'",
    [issue.id],
  );
  assert.deepEqual(history.rows, [{new_value: f.admin.id}]);
});

test('the public transition command persists the same screen fields as the issue endpoint', async (t) => {
  const f = await issueFixture(t);
  const {IssueTransitions} = await import('../src/modules/issues');
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Сверить ведомость'}), 201);
  const {statuses} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const status = statuses.find((s) => s.category === 'in_progress')!;
  await f.app.get(IssueTransitions).transition(issue, status.id, {id: f.member.id, sysadmin: false, sessionId: randomUUID()}, {labels: ['сверка']});
  const saved = await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200);
  assert.equal(saved.statusId, status.id);
  assert.deepEqual(saved.labels, ['сверка']);
});

test('malformed text in a transition screen returns a field validation error', async (t) => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Принять реестр'}), 201);
  const {statuses} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const statusId = statuses.find((s) => s.category === 'in_progress')!.id;
  for (const patch of [{title: 'Реестр\ud800'}, {description: 'Акт\ud800', descriptionVersion: 1}, {labels: ['Метка\ud800']}])
    await rejected(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {statusId, ...patch}), 400, 'INVALID_INPUT');
});
