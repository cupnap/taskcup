import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, WorkflowState} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('admin publishes a versioned draft atomically and migrates occupied statuses during live transitions', async (t) => {
  const f = await issueFixture(t);
  const route = '/projects/' + f.main.id + '/workflow';
  const state = () => f.request(f.admin, route).then((r) => response<WorkflowState>(r, 200));
  const initial = await state();
  assert.equal(initial.draft, null);
  const [todo, working, done] = initial.live.statuses;
  const draft = structuredClone(initial.live);
  draft.statuses = draft.statuses.filter((s) => s.id !== working!.id);
  const flow = draft.workflows[0]!;
  flow.statusIds = draft.statuses.map((s) => s.id);
  flow.transitions = [
    {from: todo!.id, to: done!.id, name: 'Принять результат', onlyAssignee: true, assignment: 'clear'},
  ];
  const write = (body: unknown, who = f.admin) => f.request(who, route + '/draft', 'PUT', body);
  const publish = (version: number, moves?: Record<string, string>) =>
    f.request(f.admin, route + '/publish', 'POST', {version, moves});
  await rejected(await write({version: 1, scheme: draft}, f.member), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, route), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, '/projects/' + randomUUID() + '/workflow'), 404, 'NOT_FOUND');
  await rejected(await write({version: '???', scheme: null}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, route + '?bad=true'), 400, 'INVALID_INPUT');
  const issue = await response<Issue>(
    await f.request(f.admin, f.list, 'POST', {title: 'Подготовить филиал к переезду', statusId: working!.id}),
    201,
  );
  const second = await response<Issue>(
    await f.request(f.member, f.list, 'POST', {
      title: 'Выдать пропуск на разгрузку',
      assigneeId: f.member.id,
    }),
    201,
  );
  const edited = await response<WorkflowState>(await write({version: initial.version, scheme: draft}), 200);
  assert.deepEqual(edited.live, initial.live);
  assert.deepEqual(edited.draft, draft);
  await rejected(await write({version: initial.version, scheme: draft}), 409, 'WORKFLOW_STALE');
  await rejected(await publish(edited.version), 409, 'WORKFLOW_MOVE_REQUIRED');
  assert.deepEqual(await state(), edited);
  const actions = await Promise.all([
    publish(edited.version, {[working!.id]: todo!.id}),
    f.request(f.member, '/issues/' + second.key, 'PATCH', {statusId: working!.id}),
  ]);
  const published = await response<WorkflowState>(actions[0]!, 200);
  assert.ok([200, 404, 409].includes(actions[1]!.status));
  assert.deepEqual(published.live, draft);
  assert.equal(published.draft, null);
  for (const {key} of [issue, second])
    assert.equal((await response<Issue>(await f.request(f.admin, '/issues/' + key), 200)).statusId, todo!.id);
  const history = await f.db.pool.query(
    "SELECT new_value FROM issue_history WHERE issue_id=$1 AND field='statusId'",
    [issue.id],
  );
  assert.equal(history.rows.filter((r) => r.new_value === todo!.id).length, 1);
  await rejected(
    await f.request(f.admin, '/issues/' + second.key, 'PATCH', {statusId: done!.id}),
    409,
    'ISSUE_TRANSITION_UNAVAILABLE',
  );
  const changed = await response<Issue>(
    await f.request(f.member, '/issues/' + second.key, 'PATCH', {statusId: done!.id}),
    200,
  );
  assert.equal(changed.assigneeId, null);
  assert.ok(changed.resolvedAt);
});

test('invalid workflow names and references return structured 4xx and leave the draft intact', async (t) => {
  const f = await issueFixture(t);
  const route = '/projects/' + f.main.id + '/workflow';
  const state = await response<WorkflowState>(await f.request(f.admin, route), 200);
  const cases = [
    (s: WorkflowState['live']) => {
      s.workflows[0]!.name = 'Смена\ud800';
    },
    (s: WorkflowState['live']) => {
      s.workflows[0]!.transitions[0]!.name = 'проверка\0';
    },
    (s: WorkflowState['live']) => {
      s.statuses[0]!.name = 'А'.repeat(2500);
    },
    (s: WorkflowState['live']) => {
      s.workflows[0]!.transitions.push({...s.workflows[0]!.transitions[1]!});
    },
    (s: WorkflowState['live']) => {
      s.workflows[0]!.initialStatusId = randomUUID();
    },
  ];
  for (const mutate of cases) {
    const scheme = structuredClone(state.live);
    mutate(scheme);
    await rejected(
      await f.request(f.admin, route + '/draft', 'PUT', {version: state.version, scheme}),
      400,
      'INVALID_INPUT',
    );
  }
  await rejected(await f.request(f.admin, route + '/publish', 'POST', {version: '???'}), 400, 'INVALID_INPUT');
  await rejected(
    await f.request(f.admin, '/projects/' + randomUUID() + '/workflow/publish', 'POST', {version: state.version}),
    404, 'NOT_FOUND',
  );
  assert.deepEqual(await response(await f.request(f.admin, route), 200), state);
});

test('changing an occupied status category on publication keeps resolution timestamps consistent', async (t) => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(
    await f.request(f.admin, f.list, 'POST', {title: 'Утвердить сверку'}),
    201,
  );
  const route = '/projects/' + f.main.id + '/workflow';
  const changeCategory = async (category: 'todo' | 'done') => {
    const {live, version} = await response<WorkflowState>(await f.request(f.admin, route), 200);
    live.statuses.find((s) => s.id === issue.statusId)!.category = category;
    const saved = await response<WorkflowState>(
      await f.request(f.admin, route + '/draft', 'PUT', {version, scheme: live}),
      200,
    );
    await response(await f.request(f.admin, route + '/publish', 'POST', {version: saved.version}), 200);
    return response<Issue>(await f.request(f.admin, '/issues/' + issue.key), 200);
  };
  const closed = await changeCategory('done');
  assert.ok(closed.resolvedAt, 'publishing the done category resolves affected issues');
  assert.equal(closed.status.category, 'done');
  await f.db.pool.query("UPDATE issues SET workflow_resolution='duplicate' WHERE id=$1", [issue.id]);
  const reopened = await changeCategory('todo');
  assert.equal(reopened.resolvedAt, null);
  assert.equal(reopened.extensions?.resolution, undefined);
  const cleared = await f.db.pool.query("SELECT old_value,new_value FROM issue_history WHERE issue_id=$1 AND field='resolution'", [issue.id]);
  assert.deepEqual(cleared.rows, [{old_value: 'duplicate', new_value: null}]);
  const history = await f.db.pool.query(
    "SELECT new_value FROM issue_history WHERE issue_id=$1 AND field='resolvedAt'",
    [issue.id],
  );
  assert.deepEqual(history.rows.map((r) => r.new_value).sort(), [closed.resolvedAt, null].sort());
});

test('shared retiring status can migrate to disjoint destinations for two issue types', async (t) => {
  const f = await issueFixture(t);
  const route = '/projects/' + f.main.id + '/workflow';
  const {live, version} = await response<WorkflowState>(await f.request(f.admin, route), 200);
  const {
    rows: [bug],
  } = await f.db.pool.query<{id: string}>("SELECT id FROM issue_types WHERE name='Баг' AND project_id=$1", [
    f.main.id,
  ]);
  const [original, working, done] = live.statuses;
  const task = await response<Issue>(
    await f.request(f.admin, f.list, 'POST', {title: 'Согласовать замер'}),
    201,
  );
  const defect = await response<Issue>(
    await f.request(f.admin, f.list, 'POST', {title: 'Исправить расчёт', typeId: bug!.id}),
    201,
  );
  live.statuses = live.statuses.filter((s) => s.id !== original!.id);
  const flow = live.workflows[0]!;
  flow.initialStatusId = working!.id;
  flow.statusIds = [working!.id];
  flow.transitions = [];
  live.workflows.push({
    ...flow,
    id: randomUUID(),
    name: 'Разбор дефектов',
    typeIds: [bug!.id],
    initialStatusId: done!.id,
    statusIds: [done!.id],
  });
  const saved = await response<WorkflowState>(
    await f.request(f.admin, route + '/draft', 'PUT', {version, scheme: live}),
    200,
  );
  await response(
    await f.request(f.admin, route + '/publish', 'POST', {
      version: saved.version,
      moves: {[original!.id]: working!.id},
      typeMoves: {[bug!.id]: {[original!.id]: done!.id}},
    }),
    200,
  );
  assert.equal(
    (await response<Issue>(await f.request(f.admin, '/issues/' + task.key), 200)).statusId,
    working!.id,
  );
  assert.equal(
    (await response<Issue>(await f.request(f.admin, '/issues/' + defect.key), 200)).statusId,
    done!.id,
  );
});

test('workflow administrators can load editor choices with the same grant as the draft', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  const route = '/projects/' + f.main.id + '/workflow';
  await f.db.pool.query(
    "INSERT INTO customfield_definitions(name,kind,owner_project_id) VALUES('Пункт разгрузки','text',$1)",
    [f.main.id],
  );
  await response(await f.request(f.outsider, route), 200);
  const options = await response<{types: {id: string}[]}>(
    await f.request(f.outsider, route + '/issue-options'),
    200,
  );
  assert.equal(options.types.length, 5);
  const page = await response<{items: {name: string}[]}>(
    await f.request(f.outsider, route + '/custom-fields'),
    200,
  );
  assert.deepEqual(
    page.items.map((row) => row.name),
    ['Пункт разгрузки'],
  );
  for (const path of ['/issue-options', '/custom-fields'])
    await rejected(await f.request(f.viewer, route + path), 403, 'FORBIDDEN');
});

test('publication moves archived and live issues together without restoring deleted issues', async (t) => {
  const f = await issueFixture(t);
  const route = '/projects/' + f.main.id + '/workflow';
  const {live, version} = await response<WorkflowState>(await f.request(f.admin, route), 200);
  const [todo, working] = live.statuses;
  const issues: Issue[] = [];
  for (const title of ['Проверить склад', 'Проверить старый склад'])
    issues.push(await response<Issue>(await f.request(f.admin, f.list, 'POST', {title, statusId: working!.id}), 201));
  const deletedPath = '/issues/' + issues[1]!.key;
  await response(await f.request(f.admin, deletedPath, 'DELETE'), 204);
  live.statuses = live.statuses.filter((s) => s.id !== working!.id);
  const flow = live.workflows[0]!;
  flow.statusIds = live.statuses.map((s) => s.id);
  flow.transitions = flow.transitions.filter((e) => e.to !== working!.id && e.from !== working!.id);
  const draft = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version, scheme: live}), 200);
  await response(await f.request(f.admin, route + '/publish', 'POST', {version: draft.version, moves: {[working!.id]: todo!.id}}), 200);
  await rejected(await f.request(f.admin, deletedPath), 404, 'NOT_FOUND');
  const {rows} = await f.db.pool.query('SELECT status_id, deleted_at IS NOT NULL AS deleted FROM issues WHERE project_id=$1 ORDER BY number', [f.main.id]);
  assert.deepEqual(rows, [{status_id: todo!.id, deleted: false}, {status_id: todo!.id, deleted: true}]);
  const history = await f.db.pool.query("SELECT count(*)::int AS n FROM issue_history WHERE field='statusId' AND new_value=to_jsonb($1::text) AND issue_id=ANY($2::uuid[])", [todo!.id, issues.map((i) => i.id)]);
  assert.equal(history.rows[0]!.n, 2);
});

async function retiredStatus(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  const route = '/projects/' + f.main.id + '/workflow';
  const {live, version} = await response<WorkflowState>(await f.request(f.admin, route), 200);
  const [todo, working] = live.statuses;
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Согласовать маршрут доставки', statusId: working!.id,
  }), 201);
  live.statuses = live.statuses.filter(s => s.id !== working!.id);
  const flow = live.workflows[0]!;
  flow.statusIds = live.statuses.map(s => s.id);
  flow.transitions = flow.transitions.filter(edge => edge.to !== working!.id && edge.from !== working!.id);
  const saved = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version, scheme: live}), 200);
  const publish = (who: typeof f.admin) => f.request(who, route + '/publish', 'POST', {
    version: saved.version, moves: {[working!.id]: todo!.id},
  });
  return {f, issue, todo: todo!, working: working!, publish};
}

test('a non-member workflow administrator publishes occupied statuses under the management grant', async (t) => {
  const {f, issue, todo, publish} = await retiredStatus(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  await rejected(await f.request(f.outsider, '/issues/' + issue.key), 404, 'NOT_FOUND');
  await rejected(await publish(f.member), 403, 'FORBIDDEN');
  await response(await publish(f.outsider), 200);
  assert.equal((await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200)).statusId, todo.id);
});

test('issue activity keeps the retired status name on both sides of older and migrated history', async (t) => {
  const {f, issue, todo, working, publish} = await retiredStatus(t);
  await response(await publish(f.admin), 200);
  const {items} = await response<{items: {field: string; before: string; after: string}[]}>(
    await f.request(f.viewer, '/issues/' + issue.key + '/history'), 200);
  assert.deepEqual(items.filter(i => i.field === 'statusId').map(i => [i.before, i.after]),
    [[working.name, todo.name], [todo.name, working.name]]);
});

test('moving between open categories preserves an existing workflow resolution', async (t) => {
  const {f, issue, todo, publish} = await retiredStatus(t);
  await f.db.pool.query("UPDATE issues SET workflow_resolution='duplicate' WHERE id=$1", [issue.id]);
  await response(await publish(f.admin), 200);
  const moved = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
  assert.equal(moved.statusId, todo.id);
  assert.equal(moved.extensions?.resolution, 'duplicate');
});

test('restoring a retired status identifier preserves the name of each status incarnation', async (t) => {
  const {f, issue, todo, working, publish} = await retiredStatus(t);
  await response(await publish(f.admin), 200);
  const route = '/projects/' + f.main.id + '/workflow';
  const {live, version} = await response<WorkflowState>(await f.request(f.admin, route), 200);
  const renamed = 'Проверка отгрузки';
  live.statuses.push({...working, name: renamed});
  live.workflows[0]!.statusIds.push(working.id);
  live.workflows[0]!.transitions.push({from: null, to: working.id, name: 'Начать проверку'});
  const draft = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version, scheme: live}), 200);
  await response(await f.request(f.admin, route + '/publish', 'POST', {version: draft.version}), 200);
  await response(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {statusId: working.id}), 200);
  const {items} = await response<{items: {field: string; before: string; after: string}[]}>(
    await f.request(f.viewer, '/issues/' + issue.key + '/history'), 200);
  assert.deepEqual(items.filter(i => i.field === 'statusId').map(i => [i.before, i.after]),
    [[todo.name, renamed], [working.name, todo.name], [todo.name, working.name]]);
});
