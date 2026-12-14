import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, IssueConfigProject, WorkflowScheme, WorkflowState} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {SharedWorkflowWorker} from '../src/modules/workflow/shared-worker';
import {issueFixture, rejected, response} from './issues-fixture';

const workflows = '/admin/workflow-schemes';

async function siteAdmin(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  return f;
}

test('shared workflow scheme keeps distinct project type IDs and publishes one revision to both projects', async t => {
  const f = await siteAdmin(t);
  const second = await f.project('WHSE');
  const projects = [f.main.id, second.id];
  const projectPath = (id: string) => '/projects/' + id + '/workflow';
  const {live} = await response<WorkflowState>(await f.request(f.admin, projectPath(f.main.id)), 200);
  const {rows: [bug]} = await f.db.pool.query<{catalogue_id: string}>(
    "SELECT catalogue_id FROM issue_types WHERE project_id=$1 AND name='Баг'", [f.main.id],
  );
  const [todo, working, done] = live.statuses;
  live.workflows.push({
    id: randomUUID(), name: 'Разбор дефектов', typeIds: [bug!.catalogue_id],
    statusIds: [working!.id, done!.id], initialStatusId: working!.id,
    transitions: [{from: null, to: done!.id, name: 'Закрыть дефект'}],
  });
  const input = {name: 'Единая схема складской логистики', description: '', scheme: live};
  await rejected(await f.request(f.member, workflows, 'POST', input), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, workflows, 'POST', {...input, scheme: null}), 400, 'INVALID_INPUT');
  const created = await response<{id: string; version: number}>(
    await f.request(f.admin, workflows, 'POST', input), 201,
  );
  const path = workflows + '/' + created.id;
  await rejected(await f.request(f.admin, workflows + '/' + randomUUID()), 404, 'NOT_FOUND');

  async function migrate(res: Response) {
    const {migrationId} = await response<{migrationId: string}>(res, 202);
    for (let attempt = 0; attempt < 120; attempt++) {
      const status = await response<{state: string}>(await f.request(f.admin, workflows + '/migrations/' + migrationId), 200);
      assert.notEqual(status.state, 'failed');
      if (status.state === 'completed') return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail('Shared workflow migration did not complete');
  }

  const issues: Issue[] = [];
  for (const project of projects) {
    await migrate(await f.request(f.admin, projectPath(project) + '/scheme', 'PUT', {schemeId: created.id}));
    const {live: local, version} = await response<WorkflowState>(await f.request(f.admin, projectPath(project)), 200);
    await rejected(await f.request(f.admin, projectPath(project) + '/draft', 'PUT', {version, scheme: local}),
      409, 'WORKFLOW_SHARED');
    const specialized = local.workflows.find(flow => flow.typeIds.length)!;
    assert.notEqual(specialized.typeIds[0], bug!.catalogue_id);
    issues.push(await response<Issue>(await f.request(f.admin, '/projects/' + project + '/issues', 'POST',
      {title: 'Пересчитать запасы и сверить остатки', typeId: specialized.typeIds[0]}), 201));
    assert.equal(issues.at(-1)!.statusId, specialized.initialStatusId);
  }
  assert.notEqual(issues[0]!.statusId, issues[1]!.statusId);
  const association = projectPath(f.main.id) + '/scheme';
  await rejected(await f.request(f.outsider, association), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, association), 403, 'FORBIDDEN');
  assert.deepEqual(await response(await f.request(f.admin, association), 200),
    {mode: 'company-managed', schemeId: created.id, name: input.name, migrationId: null});
  const scheme: WorkflowScheme = structuredClone(live);
  scheme.statuses = scheme.statuses.filter(status => status.id !== working!.id);
  for (const flow of scheme.workflows) {
    flow.statusIds = flow.statusIds.filter(id => id !== working!.id);
    flow.transitions = flow.transitions.filter(edge => edge.to !== working!.id && edge.from !== working!.id);
    if (flow.initialStatusId === working!.id) flow.initialStatusId = done!.id;
  }
  const draft = await response<{version: number}>(await f.request(f.admin, path + '/draft', 'PUT',
    {version: created.version, scheme}), 200);
  await rejected(await f.request(f.admin, path + '/publish', 'POST', {version: draft.version}),
    409, 'WORKFLOW_MOVE_REQUIRED');
  await rejected(await f.request(f.admin, path + '/publish', 'POST', {
    version: draft.version, moves: {[randomUUID()]: done!.id},
  }), 409, 'WORKFLOW_INVALID_MOVE');
  await migrate(await f.request(f.admin, path + '/publish', 'POST', {
    version: draft.version, moves: {[working!.id]: done!.id},
  }));
  for (const issue of issues) {
    const updated = await response<Issue>(await f.request(f.admin, '/issues/' + issue.key), 200);
    assert.equal(updated.status.category, 'done');
    assert.ok(updated.resolvedAt);
    const {rows} = await f.db.pool.query(
      "SELECT id FROM issue_history WHERE issue_id=$1 AND field='statusId' AND old_value=to_jsonb($2::text)",
      [issue.id, issue.statusId],
    );
    assert.equal(rows.length, 1);
  }
  assert.ok(todo);
});

test('portable workflow JSON can be exported and imported with a fresh scheme identity', async t => {
  const f = await siteAdmin(t);
  const {live} = await response<WorkflowState>(await f.request(f.admin, '/projects/' + f.main.id + '/workflow'), 200);
  const original = await response<{id: string}>(await f.request(f.admin, workflows, 'POST',
    {name: 'Обработка заявок', description: 'Согласование выдачи', scheme: live}), 201);
  const path = workflows + '/' + original.id + '/export';
  await rejected(await f.request(f.member, path), 403, 'FORBIDDEN');
  const data = await response<{format: string; version: number; scheme: WorkflowScheme}>(await f.request(f.admin, path), 200);
  assert.deepEqual(data.scheme, live);
  await rejected(await f.request(f.admin, workflows + '/import', 'POST', {...data, version: 999}),
    400, 'INVALID_INPUT');
  const imported = await response<{id: string; live: WorkflowScheme}>(await f.request(f.admin, workflows + '/import', 'POST',
    {...data, name: 'Копия обработки заявок'}), 201);
  assert.notEqual(imported.id, original.id);
  assert.deepEqual(imported.live, live);
  const type = (await f.db.pool.query<{id: string; name: string}>(
    "SELECT id,name FROM issue_type_catalogue WHERE name='Баг'",
  )).rows[0]!;
  const foreign = randomUUID();
  const normalized = structuredClone(live);
  normalized.workflows.push({...structuredClone(normalized.workflows[0]!), id: randomUUID(), name: 'Разбор инцидентов', typeIds: [foreign]});
  const portable = {
    ...data, name: 'Процессы другого экземпляра', scheme: normalized,
    references: {types: [{id: foreign, name: type.name}], fields: [], resolutions: []},
  };
  const remapped = await response<{live: WorkflowScheme}>(
    await f.request(f.admin, workflows + '/import', 'POST', portable), 201,
  );
  assert.deepEqual(remapped.live.workflows[1]!.typeIds, [type.id]);
  await rejected(await f.request(f.admin, workflows + '/import', 'POST', {
    ...portable, references: {...portable.references, types: [{id: foreign, name: 'Отсутствующий тип'}]},
  }), 400, 'WORKFLOW_IMPORT_REFERENCE');
});

test('a blocked workflow batch leaves new issue writes available, rejects retired statuses, and resumes exactly once', async t => {
  const f = await siteAdmin(t);
  const local = '/projects/' + f.main.id + '/workflow';
  const {live} = await response<WorkflowState>(await f.request(f.admin, local), 200);
  const {id, version} = await response<{id: string; version: number}>(await f.request(f.admin, workflows, 'POST',
    {name: 'Складская ревизия', description: '', scheme: live}), 201);
  const attachment = await response<{migrationId: string}>(
    await f.request(f.admin, local + '/scheme', 'PUT', {schemeId: id}), 202,
  );
  await waitForMigration(f, attachment.migrationId);
  const [todo, old] = live.statuses;
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST',
    {title: 'Осмотреть палеты и документы', statusId: old!.id}), 201);
  const path = workflows + '/' + id;
  live.statuses = live.statuses.filter(status => status.id !== old!.id);
  const flow = live.workflows[0]!;
  flow.statusIds = flow.statusIds.filter(status => status !== old!.id);
  flow.transitions = flow.transitions.filter(edge => edge.to !== old!.id);
  const draft = await response<{version: number}>(await f.request(f.admin, path + '/draft', 'PUT', {version, scheme: live}), 200);
  const lock = await f.db.pool.connect();
  let migrationId: string;
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT 1 FROM issues WHERE id=$1 FOR UPDATE', [issue.id]);
    ({migrationId} = await response<{migrationId: string}>(await f.request(f.admin, path + '/publish', 'POST', {
      version: draft.version, moves: {[old!.id]: todo!.id},
    }), 202));
    const duplicate = await f.request(f.admin, path + '/publish', 'POST', {version: draft.version});
    await rejected(duplicate, 409, 'WORKFLOW_MIGRATING');
    const created = await response<Issue>(await f.request(f.member, f.list, 'POST',
      {title: 'Новая задача, пока перенос ждёт блокировку'}), 201);
    assert.equal(created.statusId, todo!.id);
    await rejected(await f.request(f.member, '/issues/' + created.key, 'PATCH', {statusId: old!.id}),
      409, 'ISSUE_TRANSITION_UNAVAILABLE');
    const retryWhileRunning = await f.request(f.admin, workflows + '/migrations/' + migrationId + '/retry', 'POST', {});
    await rejected(retryWhileRunning, 409, 'WORKFLOW_MIGRATION_NOT_FAILED');
    const waitUntil = Date.now() + 2500;
    let attempts = 0;
    while (!attempts && Date.now() < waitUntil) {
      const {rows: [job]} = await f.db.pool.query<{attempts: number}>(
        'SELECT attempts FROM shared_workflow_migrations WHERE id=$1', [migrationId],
      );
      attempts = job!.attempts;
      if (!attempts) await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(attempts > 0, 'the locked issue causes a durable batch retry');
    await f.app.get(SharedWorkflowWorker).onModuleDestroy();
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
  const restarted = await createApp();
  try {
    await restarted.listen(0, '127.0.0.1');
    assert.equal((await waitForMigration(f, migrationId!)).processed, 1);
  } finally {
    await restarted.close();
  }
  assert.equal((await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200)).statusId, todo!.id);
  const events = await f.db.pool.query('SELECT id FROM outbox_events WHERE type=$1 AND payload->>\'schemeId\'=$2 AND payload->>\'operation\'=\'published\'',
    ['workflow.shared.changed', id]);
  assert.equal(events.rowCount, 1);
});

async function waitForMigration(f: Awaited<ReturnType<typeof issueFixture>>, migrationId: string) {
  for (let attempt = 0; attempt < 240; attempt++) {
    const state = await response<{state: string; processed: number}>(
      await f.request(f.admin, workflows + '/migrations/' + migrationId), 200,
    );
    assert.notEqual(state.state, 'failed');
    if (state.state === 'completed') return state;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('Shared workflow migration did not complete');
}

test('security level TQL filters and sorts visible issues without discovering hidden restrictions', async t => {
  const f = await siteAdmin(t);
  const security = '/projects/' + f.main.id + '/permission-levels';
  const levels = [];
  for (const [name, principals] of [
    ['Доступ к накладным', ['role:admin', 'role:member']],
    ['Финансовый архив', ['role:admin']],
    ['Экспедиторы', ['role:admin', 'role:member']],
  ] as const)
    levels.push(await response<{id: string}>(await f.request(f.admin, security, 'POST', {name, principals}), 201));
  const issues = [];
  for (const level of [levels[2], levels[1], levels[0], undefined]) {
    const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title:'Сверить документы по заявке'}), 201);
    if (level) await response(await f.request(f.admin, '/issues/' + issue.key + '/security', 'PUT', {levelId: level.id}), 204);
    issues.push(issue);
  }
  async function keys(q: string) {
    const result = await response<{items: {key: string}[]}>(await f.request(f.member, '/query/search?' + new URLSearchParams({q})), 200);
    return result.items.map(item => item.key);
  }
  assert.deepEqual(await keys('project = SHIP AND level IS NOT EMPTY ORDER BY level ASC'), [issues[2]!.key, issues[0]!.key]);
  assert.deepEqual(await keys('project = SHIP AND securityLevel = "' + levels[2]!.id + '"'), [issues[0]!.key]);
  assert.deepEqual(await keys('project = SHIP AND level = "Финансовый архив"'), []);
  assert.deepEqual(await keys('project = SHIP AND level != "Финансовый архив" ORDER BY level ASC'), [issues[2]!.key, issues[0]!.key]);
  assert.deepEqual(await keys('project = SHIP AND level IS EMPTY'), [issues[3]!.key]);
  await rejected(await f.request(f.member, '/issues/' + issues[1]!.key), 404, 'NOT_FOUND');
  const suggestions = await response<{values: string[]}>(
    await f.request(f.member, '/query/suggestions?field=level'), 200,
  );
  assert.deepEqual(new Set(suggestions.values), new Set(['Доступ к накладным', 'Экспедиторы']));
});

test('a revoked system token cannot change a scheme after waiting for its configuration lock', async t => {
  const f = await siteAdmin(t);
  const {live} = await response<WorkflowState>(await f.request(f.admin, '/projects/' + f.main.id + '/workflow'), 200);
  const makeToken = (scopes: string[]) => f.request(f.admin, '/profile/tokens', 'POST', {name: 'Оператор процессов', scopes})
    .then(res => response<{id: string; secret: string}>(res, 201));
  const authority = await makeToken(['system:admin']);
  const reader = await makeToken(['read']);
  const bearer = (token: typeof authority, path: string, method: string, body: unknown) =>
    fetch(f.base + path, {method, headers: {authorization: 'Bearer ' + token.secret, 'content-type': 'application/json'},
      body: JSON.stringify(body)});
  const description = 'Внутренняя инструкция по терминалу';
  const input = {name: 'Схема приёмочного контроля', description, scheme: live};
  await rejected(await bearer(reader, workflows, 'POST', input), 403, 'FORBIDDEN');
  const scheme = await response<{id: string; version: number}>(await bearer(authority, workflows, 'POST', input), 201);
  const path = workflows + '/' + scheme.id;
  const lock = await f.db.pool.connect();
  let pending: Promise<Response> | undefined;
  try {
    await lock.query('BEGIN');
    const {rows: [backend]} = await lock.query<{pid: number}>(
      'SELECT pg_backend_pid() AS pid FROM shared_workflow_schemes WHERE id=$1 FOR UPDATE', [scheme.id],
    );
    pending = bearer(authority, path, 'PATCH', {version: scheme.version, name: 'Смена инструкций', description: ''});
    const until = Date.now() + 1800;
    let blocked = false;
    while (!blocked && Date.now() < until) {
      blocked = !!(await f.db.pool.query(
        'SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) LIMIT 1',
        [backend!.pid],
      )).rowCount;
      if (!blocked) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(blocked, 'the mutation passed its first permission check and reached the row lock');
    await response(await f.request(f.admin, '/profile/tokens/' + authority.id, 'DELETE'), 204);
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
  await rejected(await pending!, 401, 'UNAUTHENTICATED');
  const preserved = await response<{name: string; version: number}>(await f.request(f.admin, path), 200);
  assert.equal(preserved.name, input.name);
  assert.equal(preserved.version, scheme.version);
  const {rows: [audit]} = await f.db.pool.query<{via: string; credential_id: string; route: string}>(
    "SELECT via,credential_id,route FROM audit_entries WHERE action='workflow.admin' AND object_id=$1", [scheme.id],
  );
  assert.deepEqual(audit, {via: 'token', credential_id: authority.id, route: '/admin/workflow-schemes'});
});

test('work type scheme switches reapply the shared workflow when a specialised type becomes available again', async t => {
  const f = await siteAdmin(t);
  const path = '/projects/' + f.main.id;
  const {live} = await response<WorkflowState>(await f.request(f.admin, path + '/workflow'), 200);
  const configuration = async () =>
    response<IssueConfigProject>(await f.request(f.admin, path + '/issue-config'), 200);
  const config = await configuration();
  const bug = config.types.find(type => type.name === 'Баг')!;
  const task = config.types.find(type => type.name === 'Задача')!;
  const working = live.statuses.find(status => status.category === 'in_progress')!;
  live.workflows.push({
    id: randomUUID(), name: 'Расследование дефектов', typeIds: [bug.id],
    statusIds: [working.id], initialStatusId: working.id, transitions: [],
  });
  const scheme = await response<{id: string}>(await f.request(f.admin, workflows, 'POST',
    {name: 'Процессы досмотра', description: '', scheme: live}), 201);
  const alternate = await response<{id: string}>(await f.request(f.admin, '/admin/issue-config/type-schemes', 'POST',
    {name: 'Только задачи по досмотру', memberIds: [task.id], defaultId: task.id}), 201);

  const assignTypes = async (typeSchemeId: string) => {
    const {version, prioritySchemeId} = await configuration();
    await response(await f.request(f.admin, path + '/issue-config', 'PUT', {version, prioritySchemeId, typeSchemeId}), 200);
  };
  await assignTypes(alternate.id);
  const {migrationId} = await response<{migrationId: string}>(
    await f.request(f.admin, path + '/workflow/scheme', 'PUT', {schemeId: scheme.id}), 202,
  );
  await waitForMigration(f, migrationId);
  const withoutBug = await response<WorkflowState>(await f.request(f.admin, path + '/workflow'), 200);
  assert.equal(withoutBug.live.workflows.length, 1);

  await assignTypes(config.typeSchemeId);
  const restored = await response<WorkflowState>(await f.request(f.admin, path + '/workflow'), 200);
  const specialized = restored.live.workflows.find(flow => flow.name === 'Расследование дефектов')!;
  assert.equal(specialized.typeIds.length, 1);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST',
    {title: 'Проверить датчик на погрузочной рампе', typeId: bug.id}), 201);
  assert.equal(issue.statusId, specialized.initialStatusId);
  assert.equal(issue.status.name, working.name);
});
