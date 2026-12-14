import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import type {Issue, IssueOptions, WorkflowEdge, WorkflowState} from '@taskcup/shared';
import {lockIssueConfiguration} from '../src/core/issue-configuration';
import {issueFixture, rejected, response} from './issues-fixture';
import {createIssue, deliveries, subscribe, until, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';

async function configure(t: TestContext) {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/workflow';
  const state = await response<WorkflowState>(await f.request(f.admin, path), 200);
  const finished = state.live.statuses.find(status => status.category === 'done')!;
  const edge = state.live.workflows[0]!.transitions.find(transition => transition.to === finished.id)!;
  async function publish(postFunctions: WorkflowEdge['postFunctions'], validators?: WorkflowEdge['validators']) {
    edge.postFunctions = postFunctions;
    edge.validators = validators;
    const draft = await response<WorkflowState>(await f.request(
      f.admin, path + '/draft', 'PUT', {version: state.version, scheme: state.live},
    ), 200);
    await response(await f.request(f.admin, path + '/publish', 'POST', {version: draft.version}), 200);
  }
  const transition = (issue: Issue, fields: object = {}) => f.request(f.member, '/issues/' + issue.key, 'PATCH', {
    ...fields, statusId: finished.id,
  });
  return {...f, finished, publish, transition};
}

test('a workflow sends only the selected webhook after validated commit and retries a failed receiver', async t => {
  withWebhookEnv(t, {WEBHOOK_RETRY_BASE_MS: '35'});
  const f = await configure(t);
  const issue = await createIssue(f, 'Сверить ведомость товарной приёмки');
  let failed = false;
  const receiver = await webhookReceiver(t, ({reply, path}) => {
    reply.writeHead(path === '/selected' && !failed ? 503 : 204).end();
    if (path === '/selected') failed = true;
  });
  const target = await subscribe(f, receiver.url + '/selected', {events: ['issue.created']});
  const other = await subscribe(f, receiver.url + '/unselected', {events: ['issue.created']});
  const eventHook = await subscribe(f, receiver.url + '/named', {events: ['workflow.transition.event']});
  await f.publish([
    {kind: 'event', name: 'acceptance.completed'},
    {kind: 'webhook', subscriptionId: target.id},
  ], [
    {kind: 'regex', field: 'title', pattern: '^Принята ведомость [0-9]+$'},
  ]);
  const bad = await f.transition(issue, {title: 'Уточняется'});
  assert.equal(bad.status, 422);
  await bad.body?.cancel();
  assert.deepEqual(await deliveries(f, target.id), []);
  const attempts = await Promise.all([
    f.transition(issue, {title: 'Принята ведомость 778'}), f.transition(issue, {title: 'Принята ведомость 778'}),
  ]);
  for (const attempt of attempts) await response<Issue>(attempt, 200);
  const delivery = await until(async () => (await deliveries(f, target.id)).find(job => job.status === 'delivered'),
    'workflow webhook retried and delivered', 12000);
  assert.equal(delivery.attempt_count, 2);
  assert.deepEqual(delivery.issue_ids, [issue.id]);
  assert.deepEqual(await deliveries(f, other.id), []);
  const named = await until(() => receiver.requests.find(({path}) => path === '/named'), 'named workflow event');
  assert.equal(named.body.event, 'workflow.transition.event');
  assert.deepEqual(named.body.objects.flatMap(item => item.kind === 'issue' ? item.workflowEvents ?? [] : []), ['acceptance.completed']);
  assert.equal((await deliveries(f, eventHook.id)).length, 1);
  const targeted = receiver.requests.filter(({path}) => path !== '/named');
  assert.deepEqual(targeted.map(({path}) => path), ['/selected', '/selected']);
  for (const {body} of targeted) {
    assert.equal(body.event, 'workflow.transition.webhook');
    assert.equal(body.id, delivery.event_id);
    assert.ok(body.objects.some(item => item.kind === 'issue' && item.fields?.title === 'Принята ведомость 778'));
  }
});

test('rule effects on a hidden member are rolled back with the transition and event', async t => {
  const f = await configure(t);
  const issue = await createIssue(f, 'Сохранить исходную ведомость');
  await f.publish([
    {kind: 'set-field', field: 'title', value: 'Ведомость согласована'},
    {kind: 'event', name: 'acceptance.completed'},
    {kind: 'set-field', field: 'assigneeId', value: f.outsider.id},
  ]);
  await rejected(await f.transition(issue), 404, 'NOT_FOUND');
  const saved = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
  assert.equal(saved.statusId, issue.statusId);
  assert.equal(saved.title, issue.title);
  assert.equal(saved.assigneeId, issue.assigneeId);
  assert.equal((await f.db.pool.query(
    "SELECT 1 FROM outbox_events WHERE type='workflow.transition.event' AND payload->>'issueId'=$1",
    [issue.id],
  )).rowCount, 0);
});

test('a security post-function applies to subtasks and suppresses delivery to a newly excluded webhook actor', async t => {
  withWebhookEnv(t);
  const f = await configure(t);
  const level = (await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Закрытая приёмка',ARRAY['role:member']) RETURNING id",
    [f.main.id],
  )).rows[0]!;
  const {types} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Зафиксировать материалы проверки'}), 201);
  const subtask = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Сверить закрытые акты', typeId: types.find(type => type.subtask)!.id, parentId: issue.id,
  }), 201);
  const receiver = await webhookReceiver(t, ({reply}) => reply.writeHead(204).end());
  const target = await subscribe(f, receiver.url, {events: ['issue.created']});
  await f.publish([{kind: 'security-level', levelId: level.id}, {kind: 'webhook', subscriptionId: target.id}]);
  const transitioned = await response<Issue>(await f.transition(issue), 200);
  assert.equal(transitioned.status.category, 'done');
  for (const item of [issue, subtask]) {
    const path = '/issues/' + item.key;
    await rejected(await f.request(f.admin, path), 404, 'NOT_FOUND');
    await response<Issue>(await f.request(f.member, path), 200);
    assert.equal((await f.db.pool.query(
      "SELECT FROM issue_history WHERE issue_id=$1 AND field='securityLevelId' AND new_value=to_jsonb($2::uuid)",
      [item.id, level.id],
    )).rowCount, 1);
  }
  const skipped = await until(async () => (await deliveries(f, target.id)).find(job => job.status === 'skipped'),
    'security-filtered workflow delivery');
  assert.equal(skipped.attempt_count, 0);
  assert.deepEqual(receiver.requests, []);
});

test('retyping a work item cannot skip transition rules by also selecting a different destination', async t => {
  const f = await issueFixture(t);
  const workflow = '/projects/' + f.main.id + '/workflow';
  const state = await response<WorkflowState>(await f.request(f.admin, workflow), 200);
  const {types} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const type = types.find(candidate => !candidate.isDefault && !candidate.epic && !candidate.subtask)!;
  const working = state.live.statuses.find(status => status.category === 'in_progress')!;
  const done = state.live.statuses.find(status => status.category === 'done')!;
  state.live.workflows.push({
    id: randomUUID(), name: 'Рассмотрение претензии', typeIds: [type.id], initialStatusId: working.id,
    statusIds: [working.id, done.id], transitions: [{
      from: working.id, to: done.id, name: 'Закрыть претензию',
      validators: [{kind: 'regex', field: 'title', pattern: '^Решение [0-9]+$'}],
    }],
  });
  const draft = await response<WorkflowState>(await f.request(f.admin, workflow + '/draft', 'PUT', {
    version: state.version, scheme: state.live,
  }), 200);
  await response(await f.request(f.admin, workflow + '/publish', 'POST', {version: draft.version}), 200);
  const issue = await createIssue(f, 'Рассмотреть требования по договору');
  const edit = (patch: unknown) => f.request(f.member, '/issues/' + issue.key, 'PATCH', patch);
  await rejected(await edit({typeId: type.id, statusId: done.id}), 409, 'WORKFLOW_TYPE_TRANSITION');
  const retyped = await response<Issue>(await edit({typeId: type.id}), 200);
  assert.equal(retyped.typeId, type.id);
  assert.equal(retyped.statusId, working.id);
  await rejected(await edit({statusId: done.id}), 422, 'WORKFLOW_VALIDATION_FAILED');
  assert.equal((await response<Issue>(await edit({statusId: done.id, title: 'Решение 142'}), 200)).statusId, done.id);
});

test('revoking a bearer while a transition waits rolls back all workflow effects', async t => {
  const f = await configure(t);
  const issue = await createIssue(f, 'Сверить акт до закрытия');
  await f.publish([
    {kind: 'set-field', field: 'title', value: 'Закрытие подтверждено'},
    {kind: 'event', name: 'acceptance.confirmed'},
  ]);
  const newToken = () => f.request(f.member, '/profile/tokens', 'POST', {
    name: 'Складская интеграция', scopes: ['write'],
  }).then(result => response<{id: string; secret: string}>(result, 201));
  const token = await newToken();
  const path = '/issues/' + issue.key;
  const move = (secret: string) => fetch(f.base + path, {
    method: 'PATCH', headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
    body: JSON.stringify({statusId: f.finished.id}),
  });
  const {pending} = await f.db.transaction(async ({client}) => {
    await lockIssueConfiguration(client, 'write');
    const pending = move(token.secret);
    await until(async () => (await client.query(
      `SELECT FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=8351961 AND NOT granted
       AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`,
    )).rowCount ? true : undefined, 'bearer admitted and waiting for the configuration lock', 2500);
    await client.query('UPDATE api_tokens SET revoked_at=clock_timestamp() WHERE id=$1', [token.id]);
    return {pending};
  });
  await rejected(await pending, 401, 'UNAUTHENTICATED');
  const saved = await response<Issue>(await f.request(f.member, path), 200);
  assert.equal(saved.statusId, issue.statusId);
  assert.equal(saved.title, issue.title);
  assert.equal((await f.db.pool.query(
    "SELECT FROM outbox_events WHERE type='workflow.transition.event' AND payload->>'issueId'=$1", [issue.id],
  )).rowCount, 0);
  const applied = await response<Issue>(await move((await newToken()).secret), 200);
  assert.equal(applied.title, 'Закрытие подтверждено');
  assert.equal(applied.statusId, f.finished.id);
});
