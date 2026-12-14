import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import type {Issue, IssueOptions, IssueTransition, WorkflowState} from '@taskcup/shared';
import {ApiError} from '../src/core';
import {issueFixture, rejected, response} from './issues-fixture';

async function fixture(t: TestContext) {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/workflow';
  const state = await response<WorkflowState>(await f.request(f.admin, path), 200);
  const [todo, working, done] = state.live.statuses;
  assert.ok(todo && working && done);
  const edge = state.live.workflows[0]!.transitions.find(transition => transition.to === done.id)!;
  const draft = (who = f.admin) => f.request(who, path + '/draft', 'PUT', {version: state.version, scheme: state.live});
  async function publish() {
    const saved = await response<WorkflowState>(await draft(), 200);
    await response(await f.request(f.admin, path + '/publish', 'POST', {version: saved.version}), 200);
  }
  async function create(title: string) {
    return response<Issue>(await f.request(f.member, f.list, 'POST', {title}), 201);
  }
  const edit = (who: typeof f.admin, issue: Issue, body: unknown) => f.request(who, '/issues/' + issue.key, 'PATCH', body);
  const choices = async (who: typeof f.admin, issue: Issue) =>
    (await response<IssueTransition[]>(await f.request(who, '/issues/' + issue.key + '/transitions'), 200)).map(({id}) => id);
  return {...f, path, state, edge, todo, working, done, draft, publish, create, edit, choices};
}

test('published conditions filter transitions by role, field and a previously visited status', async t => {
  const f = await fixture(t);
  Object.assign(f.edge, {conditions: [
    {kind: 'principal', principal: {kind: 'role', id: 'admin'}},
    {kind: 'field-value', field: 'labels', value: ['приёмка']},
    {kind: 'previous-status', statusId: f.todo.id},
  ]});
  const issue = await f.create('Проверить ведомость поставки');
  await rejected(await f.draft(f.member), 403, 'FORBIDDEN');
  await f.publish();
  assert.ok(!(await f.choices(f.admin, issue)).includes(f.done.id));
  await response(await f.edit(f.admin, issue, {statusId: f.working.id, labels: ['приёмка']}), 200);
  assert.ok(!(await f.choices(f.member, issue)).includes(f.done.id));
  assert.ok((await f.choices(f.admin, issue)).includes(f.done.id));
  await rejected(await f.edit(f.member, issue, {statusId: f.done.id}), 409, 'ISSUE_TRANSITION_UNAVAILABLE');
  await response(await f.edit(f.admin, issue, {statusId: f.done.id}), 200);
  await rejected(await f.edit(f.outsider, issue, {statusId: f.working.id}), 404, 'NOT_FOUND');
});

test('workflow validators reject an invalid submission before any history or effects are committed', async t => {
  const f = await fixture(t);
  Object.assign(f.edge, {validators: [
    {kind: 'regex', field: 'title', pattern: '^Акт №[0-9]+$'},
    {kind: 'field-changed', field: 'title'},
  ]});
  await f.publish();
  const issue = await f.create('Проверить реквизиты акта');
  assert.ok((await f.choices(f.member, issue)).includes(f.done.id));
  await rejected(await f.edit(f.member, issue, {statusId: f.done.id, title: 'акт'}), 422, 'WORKFLOW_VALIDATION_FAILED');
  const unchanged = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
  assert.equal(unchanged.title, issue.title);
  assert.equal(unchanged.statusId, issue.statusId);
  const updated = await response<Issue>(await f.edit(f.member, issue, {statusId: f.done.id, title: 'Акт №2026'}), 200);
  assert.equal(updated.title, 'Акт №2026');
});

test('ordered post-functions copy, set and clear fields atomically and run once across racing transitions', async t => {
  const f = await fixture(t);
  Object.assign(f.edge, {postFunctions: [
    {kind: 'set-field', field: 'title', value: 'Документы приняты'},
    {kind: 'copy-field', source: 'title', field: 'description'},
    {kind: 'clear-field', field: 'dueDate'},
    {kind: 'assign', source: 'author'},
    {kind: 'event', name: 'acceptance.confirmed'},
  ]});
  const issue = await f.create('Проверить документы');
  await response(await f.edit(f.member, issue, {dueDate: '2027-01-31'}), 200);
  await f.publish();
  for (const result of await Promise.all([1, 2].map(() => f.edit(f.admin, issue, {statusId: f.done.id})))) {
    const updated = await response<Issue>(result, 200);
    assert.equal(updated.title, 'Документы приняты');
    assert.equal(updated.description, 'Документы приняты');
    assert.equal(updated.dueDate, null);
    assert.equal(updated.assigneeId, f.member.id);
  }
  const {rows} = await f.db.pool.query(
    "SELECT count(*)::int AS count FROM outbox_events WHERE type='workflow.transition.event' AND payload->>'issueId'=$1",
    [issue.id],
  );
  assert.equal(rows[0]?.count, 1);
});

test('status and transition properties restrict granted permissions without hiding the issue', async t => {
  const f = await fixture(t);
  Object.assign(f.todo, {properties: {editable: false}});
  Object.assign(f.edge, {properties: {permissions: [{action: 'issue.transition', allow: [{kind: 'role', id: 'admin'}]}]}});
  await f.publish();
  const issue = await f.create('Зафиксированный акт');
  const read = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
  assert.ok(!read.actions.includes('issue.edit'));
  await rejected(await f.edit(f.member, issue, {title: 'Изменить акт'}), 403, 'FORBIDDEN');
  assert.ok(!(await f.choices(f.member, issue)).includes(f.done.id));
  await response(await f.edit(f.admin, issue, {statusId: f.done.id}), 200);
});

test('workflow drafts reject invalid regex syntax and unknown rule fields with an input error', async t => {
  const f = await fixture(t);
  Object.assign(f.edge, {validators: [{kind: 'regex', field: 'title', pattern: '('}]});
  await rejected(await f.draft(), 400, 'INVALID_INPUT');
  Object.assign(f.edge, {validators: [{kind: 'field-changed', field: randomUUID()}]});
  await rejected(await f.draft(), 400, 'WORKFLOW_FIELD_CONTEXT');
});

test('group membership and visible subtask status are enforced while hidden children remain indistinguishable', async t => {
  const f = await fixture(t);
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const groupId = randomUUID();
  await f.db.pool.query('INSERT INTO permission_groups(id,name) VALUES($1,$2)', [groupId, 'Приёмка склада']);
  await f.db.pool.query('INSERT INTO permission_group_members VALUES($1,$2),($1,$3)', [groupId, f.admin.id, f.member.id]);
  f.edge.conditions = [
    {kind: 'principal', principal: {kind: 'group', id: groupId}},
    {kind: 'subtasks-in-status', statusIds: [f.done.id]},
  ];
  const parent = await f.create('Контроль отгрузки груза');
  const createChild = async (title: string) => response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title, typeId: types.find(type => type.subtask)!.id, parentId: parent.id,
  }), 201);
  const visible = await createChild('Сверить накладную');
  const hidden = await createChild('Внутреннее согласование');
  const level = randomUUID();
  await f.db.pool.query(
    "INSERT INTO permission_levels(id,project_id,name,principals) VALUES($1,$2,'Руководители',ARRAY['role:admin'])",
    [level, f.main.id],
  );
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1', [hidden.id, level]);
  await f.publish();
  await rejected(await f.request(f.member, '/issues/' + hidden.key), 404, 'NOT_FOUND');
  await rejected(await f.edit(f.member, parent, {statusId: f.done.id}), 409, 'ISSUE_TRANSITION_UNAVAILABLE');
  await response(await f.edit(f.admin, visible, {statusId: f.done.id}), 200);
  assert.ok(!(await f.choices(f.admin, parent)).includes(f.done.id));
  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2', [groupId, f.member.id]);
  assert.ok(!(await f.choices(f.member, parent)).includes(f.done.id));
  await f.db.pool.query('INSERT INTO permission_group_members VALUES($1,$2)', [groupId, f.member.id]);
  await response(await f.edit(f.member, parent, {statusId: f.done.id}), 200);
});

test('date, permission, child completion and hidden transition rules apply to service commands', async t => {
  const f = await fixture(t);
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  f.edge.validators = [
    {kind: 'date-compare', field: 'dueDate', operator: 'on-or-after', target: {kind: 'date', value: '2026-11-30'}},
    {kind: 'user-permission', field: 'assigneeId', action: 'workflow.manage'},
    {kind: 'children-done'},
  ];
  const hiddenEdge = f.state.live.workflows[0]!.transitions.find(edge => edge.to === f.working.id)!;
  hiddenEdge.conditions = [
    {kind: 'hidden'}, {kind: 'principal', principal: {kind: 'role', id: 'admin'}},
  ];
  const parent = await f.create('Проверить договор');
  const child = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Сверить реквизиты', parentId: parent.id, typeId: types.find(type => type.subtask)!.id,
  }), 201);
  await f.publish();
  assert.ok(!(await f.choices(f.member, parent)).includes(f.working.id));
  const {IssueTransitions} = await import('../src/modules/issues');
  const commands = f.app.get(IssueTransitions);
  const actor = {id: f.member.id, sysadmin: false, sessionId: randomUUID()};
  await assert.rejects(commands.transition(parent, f.working.id, actor), (error: unknown) =>
    error instanceof ApiError && error.getStatus() === 409 &&
    (error.getResponse() as {error: {code: string}}).error.code === 'ISSUE_TRANSITION_UNAVAILABLE');
  assert.ok(!(await f.choices(f.admin, parent)).includes(f.working.id));
  const admin = {...actor, id: f.admin.id};
  await assert.rejects(commands.transition(parent, f.working.id, admin),
    (error: unknown) => error instanceof ApiError && error.getStatus() === 409);
  await assert.rejects(commands.transitionInternal(parent, f.working.id, actor),
    (error: unknown) => error instanceof ApiError && error.getStatus() === 409);
  await commands.transitionInternal(parent, f.working.id, admin);
  const move = (fields: object) => f.edit(f.member, parent, {statusId: f.done.id, ...fields});
  await rejected(await move({dueDate: '2026-11-29', assigneeId: f.admin.id}), 422, 'WORKFLOW_VALIDATION_FAILED');
  await rejected(await move({dueDate: '2026-11-30', assigneeId: f.member.id}), 422, 'WORKFLOW_VALIDATION_FAILED');
  await rejected(await move({dueDate: '2026-11-30', assigneeId: f.admin.id}), 422, 'WORKFLOW_VALIDATION_FAILED');
  await response(await f.edit(f.admin, child, {statusId: f.done.id, dueDate: '2026-11-30', assigneeId: f.admin.id}), 200);
  await commands.transition(parent, f.done.id, actor, {dueDate: '2026-11-30', assigneeId: f.admin.id});
  assert.equal((await response<Issue>(await f.request(f.member, '/issues/' + parent.key), 200)).statusId, f.done.id);
});

test('a shared workflow maps historical statuses and security levels to each attached project', async t => {
  const f = await fixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const issue = await f.create('Проверить акт выдачи');
  await response(await f.edit(f.member, issue, {statusId: f.working.id}), 200);
  const levelId = randomUUID();
  const security = await response<{id: string}>(await f.request(f.admin, '/admin/issue-security-schemes', 'POST', {
    name: 'Ограничить видимость после закрытия',
    description: '',
    levels: [{id: levelId, name: 'Подтверждённые акты', principals: ['role:admin']}],
    defaultLevelId: null,
  }), 201);
  const {live} = f.state;
  const statuses = new Map(live.statuses.map(status => [status.id, randomUUID()]));
  const localToShared = (statusId: string) => statuses.get(statusId)!;
  f.edge.validators = [{kind: 'previous-status', statusId: localToShared(f.todo.id), mostRecent: true}];
  f.edge.postFunctions = [{kind: 'security-level', levelId}];
  const scheme = {
    statuses: live.statuses.map(status => ({...status, id: localToShared(status.id)})),
    workflows: live.workflows.map(flow => ({
      ...flow, initialStatusId: localToShared(flow.initialStatusId), statusIds: flow.statusIds.map(localToShared),
      transitions: flow.transitions.map(edge => ({
        ...edge, from: edge.from === null ? null : localToShared(edge.from), to: localToShared(edge.to),
      })),
    })),
  };
  const admin = '/admin/workflow-schemes';
  const workflow = await response<{id: string}>(await f.request(f.admin, admin, 'POST', {
    name: 'Закрытие реестра', description: '', scheme,
  }), 201);
  const attach = () => f.request(f.admin, f.path + '/scheme', 'PUT', {schemeId: workflow.id});
  await rejected(await attach(), 400, 'INVALID_INPUT');
  await response(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels/scheme', 'PUT', {schemeId: security.id}), 200);
  const {migrationId} = await response<{migrationId: string}>(await attach(), 202);
  for (let attempt = 0; ; attempt++) {
    const {state} = await response<{state: string}>(await f.request(f.admin, admin + '/migrations/' + migrationId), 200);
    if (state === 'completed') break;
    assert.notEqual(state, 'failed');
    assert.ok(attempt < 120, 'Shared workflow migration completed');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const closed = await response<Issue>(await f.edit(f.admin, issue, {statusId: f.done.id}), 200);
  assert.equal(closed.statusId, f.done.id);
  const local = (await f.db.pool.query<{id: string}>(
    'SELECT id FROM permission_levels WHERE project_id=$1 AND scheme_level_id=$2', [f.main.id, levelId],
  )).rows[0]!;
  assert.equal(closed.extensions?.securityLevelId, local.id);
  await rejected(await f.request(f.member, '/issues/' + issue.key), 404, 'NOT_FOUND');
});

test('workflow rules compare and update fields from registered issue extensions', async t => {
  const f = await fixture(t);
  Object.assign(f.edge, {
    validators: [{kind: 'date-compare', field: 'dueDate', operator: 'on-or-after', target: {kind: 'field', field: 'startDate'}}],
    postFunctions: [
      {kind: 'set-field', field: 'environment', value: 'Склад и терминал'},
      {kind: 'copy-field', field: 'description', source: 'environment'},
      {kind: 'clear-field', field: 'storyPoints'},
    ],
  });
  const issue = await f.create('Сверить время приёмки');
  await response(await f.edit(f.admin, issue, {extensions: {startDate: '2027-01-31', storyPoints: 5}}), 200);
  await f.publish();
  await rejected(await f.edit(f.admin, issue, {statusId: f.done.id, dueDate: '2027-01-30'}), 422, 'WORKFLOW_VALIDATION_FAILED');
  const updated = await response<Issue>(await f.edit(f.admin, issue, {statusId: f.done.id, dueDate: '2027-01-31'}), 200);
  assert.equal(updated.description, 'Склад и терминал');
  assert.equal(updated.extensions?.environment, 'Склад и терминал');
  assert.ok(updated.extensions?.storyPoints == null);
});
