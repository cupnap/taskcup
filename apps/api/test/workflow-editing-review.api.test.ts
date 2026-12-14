import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {test, type TestContext} from 'node:test';
import type {
  Issue, IssueOptions, IssueSecurityAssociation, IssueSecurityScheme, IssueStatus, SharedWorkflowAssociation,
  SharedWorkflowExport, SharedWorkflowMigration, SharedWorkflowState, WorkflowApprovalRound, WorkflowState,
} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

type WorkflowQueued = {migrationId: string | null};

const workflows = '/admin/workflow-schemes';
const security = '/admin/issue-security-schemes';
const projectWorkflow = (id: string) => '/projects/' + id + '/workflow';
const projectSecurity = (id: string) => '/projects/' + id + '/permission-levels/scheme';

async function setup(t: TestContext) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const readWorkflow = async (projectId: string) =>
    response<WorkflowState>(await f.request(f.admin, projectWorkflow(projectId)), 200);
  const createWorkflow = async (scheme: WorkflowState['live'], name: string) =>
    response<SharedWorkflowState>(await f.request(f.admin, workflows, 'POST', {name, description: '', scheme}), 201);
  const attachWorkflow = async (projectId: string, schemeId: string) =>
    response<WorkflowQueued>(await f.request(f.admin, projectWorkflow(projectId) + '/scheme', 'PUT', {schemeId}), 202);
  const waitForWorkflow = async (id: string | null) => {
    assert.ok(id, 'Expected a queued workflow migration');
    const end = Date.now() + 10_000;
    do {
      const job = await response<SharedWorkflowMigration>(await f.request(f.admin, workflows + '/migrations/' + id), 200);
      if (job.state === 'completed') return job;
      assert.notEqual(job.state, 'failed', job.errorCode ?? 'Workflow migration failed');
      await delay(40);
    } while (Date.now() < end);
    assert.fail('Workflow migration did not complete');
  };
  return {...f, readWorkflow, createWorkflow, attachWorkflow, waitForWorkflow};
}

test('W1 a paused shared workflow publication preserves issue editing and transitions across two projects', async t => {
  const f = await setup(t);
  const second = await f.project('WHSE');
  const third = await f.project('YARD');
  const projects = [f.main, second];
  await response(await f.request(f.admin, '/projects/' + second.id + '/members', 'POST',
    {userId: f.member.id, role: 'member'}), 201);
  const {live} = await f.readWorkflow(f.main.id);
  const created = await f.createWorkflow(live, 'Общий процесс приёмки');
  const retired = live.statuses.find(status => status.category === 'in_progress')!;
  const done = live.statuses.find(status => status.category === 'done')!;
  const initial = live.statuses.find(status => status.category === 'todo')!;
  const work = [];
  for (const project of projects) {
    const attached = await f.attachWorkflow(project.id, created.id);
    assert.equal((await f.waitForWorkflow(attached.migrationId)).processed, 0);
    const {live: local} = await f.readWorkflow(project.id);
    const localRetired = local.statuses.find(status => status.name === retired.name)!;
    const localDone = local.statuses.find(status => status.name === done.name)!;
    const list = '/projects/' + project.id + '/issues';
    const issue = await response<Issue>(await f.request(f.member, list, 'POST',
      {title: 'Пересчитать груз · ' + project.key}), 201);
    const path = '/issues/' + issue.key;
    const moved = await response<Issue>(await f.request(f.member, path, 'PATCH', {statusId: localRetired.id}), 200);
    assert.equal(moved.statusId, localRetired.id);
    work.push({project, path, key: issue.key, workingId: localRetired.id, doneId: localDone.id});
  }
  const scheme = {
    ...live,
    statuses: live.statuses.filter(status => status.id !== retired.id),
    workflows: live.workflows.map(flow => ({
      ...flow,
      initialStatusId: flow.initialStatusId === retired.id ? initial.id : flow.initialStatusId,
      statusIds: flow.statusIds.filter(id => id !== retired.id),
      transitions: flow.transitions.filter(edge => edge.to !== retired.id && edge.from !== retired.id),
    })),
  };
  const address = workflows + '/' + created.id;
  const draft = await response<SharedWorkflowState>(await f.request(f.admin, address + '/draft', 'PUT',
    {version: created.version, scheme}), 200);
  const search = async () => {
    const params = new URLSearchParams({q: 'status = "' + retired.name + '"', limit: '50'});
    const page = await response<{count: number; items: Pick<Issue, 'key'>[]}>(await f.request(f.member, '/query/search?' + params), 200);
    assert.equal(page.count, page.items.length);
    return page.items.map(issue => issue.key).sort();
  };
  const lock = await f.db.pool.connect();
  let queued: WorkflowQueued;
  try {
    await lock.query("SELECT pg_advisory_lock(hashtext('workflow.shared.migrations'))");
    queued = await response<WorkflowQueued>(await f.request(f.admin, address + '/publish', 'POST',
      {version: draft.version, moves: {[retired.id]: done.id}}), 202);
    await rejected(await f.request(f.admin, projectWorkflow(third.id) + '/scheme', 'PUT', {schemeId: created.id}),
      409, 'WORKFLOW_MIGRATING');
    await rejected(await f.request(f.admin, projectWorkflow(second.id) + '/scheme', 'PUT', {schemeId: null}),
      409, 'WORKFLOW_MIGRATING');
    const localDraft = await f.readWorkflow(f.main.id);
    await rejected(await f.request(f.admin, projectWorkflow(f.main.id) + '/draft', 'PUT',
      {version: localDraft.version, scheme: localDraft.live}), 409, 'WORKFLOW_SHARED');
    for (const {project, path, workingId, doneId} of work) {
      const before = await response<Issue>(await f.request(f.member, path), 200);
      assert.equal(before.statusId, workingId);
      const title = 'Уточнить число палет · ' + project.key;
      const edited = await response<Issue>(await f.request(f.member, path, 'PATCH', {title}), 200);
      assert.equal(edited.title, title);
      assert.equal(edited.statusId, workingId);
      const options = await response<IssueOptions>(await f.request(f.member, '/projects/' + project.id + '/issue-options'), 200);
      assert.deepEqual(new Set(options.statuses.map(status => status.name)), new Set([initial.name, done.name]));
      const transitions = await response<IssueStatus[]>(await f.request(f.member, path + '/transitions'), 200);
      assert.equal(transitions.some(status => status.id === workingId), false);
      assert.equal(transitions.some(status => status.id === doneId), true);
    }
    assert.deepEqual(await search(), work.map(issue => issue.key).sort());
    const manual = work[1]!;
    const moved = await response<Issue>(await f.request(f.member, manual.path, 'PATCH', {statusId: manual.doneId}), 200);
    assert.equal(moved.statusId, manual.doneId);
    assert.ok(moved.resolvedAt);
    assert.deepEqual(await search(), [work[0]!.key]);
    const fresh = await response<Issue>(await f.request(f.member, '/projects/' + second.id + '/issues', 'POST',
      {title: 'Принять новую накладную во время публикации'}), 201);
    assert.equal(fresh.status.name, initial.name);
  } finally {
    await lock.query("SELECT pg_advisory_unlock(hashtext('workflow.shared.migrations'))");
    lock.release();
  }
  assert.equal((await f.waitForWorkflow(queued.migrationId)).processed, 1);
  for (const {project, path, doneId} of work) {
    const issue = await response<Issue>(await f.request(f.member, path), 200);
    assert.equal(issue.statusId, doneId);
    assert.ok(issue.resolvedAt);
    const {live: current} = await f.readWorkflow(project.id);
    assert.deepEqual(new Set(current.statuses.map(status => status.name)), new Set([initial.name, done.name]));
  }
});

test('a paused shared workflow migration protects an issue entering its replacement approval status', async t => {
  const f = await setup(t);
  const {live} = await f.readWorkflow(f.main.id);
  const retired = live.statuses.find(status => status.category === 'in_progress')!;
  const done = live.statuses.find(status => status.category === 'done')!;
  const returned = live.statuses.find(status => status.category === 'todo')!;
  const approval = {name: 'Решение по договору', approverIds: [f.member.id],
    statusId: retired.id, approvedStatusId: done.id, declinedStatusId: returned.id};
  live.workflows[0]!.approvals = [approval];
  const created = await f.createWorkflow(live, 'Проверка договора поставки');
  await f.waitForWorkflow((await f.attachWorkflow(f.main.id, created.id)).migrationId);
  const {live: local} = await f.readWorkflow(f.main.id);
  const localRetired = local.statuses.find(status => status.name === retired.name)!;
  const localDone = local.statuses.find(status => status.name === done.name)!;
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Согласовать условия приёмки', statusId: localRetired.id,
  }), 201);
  const detail = '/issues/' + issue.key;
  const approvals = detail + '/approvals';
  const rounds = async () => (await response<{items: WorkflowApprovalRound[]}>(await f.request(f.member, approvals), 200)).items;
  const [before] = await rounds();
  const replacement = {...retired, id: randomUUID(), name: 'Согласование с заказчиком'};
  const scheme = {...live, statuses: live.statuses.map(status => status.id === retired.id ? replacement : status),
    workflows: live.workflows.map(flow => ({...flow,
      statusIds: flow.statusIds.map(id => id === retired.id ? replacement.id : id),
      transitions: flow.transitions.map(edge => ({...edge, from: edge.from === retired.id ? replacement.id : edge.from,
        to: edge.to === retired.id ? replacement.id : edge.to})),
      approvals: [{...approval, statusId: replacement.id}],
    }))};
  const address = workflows + '/' + created.id;
  const draft = await response<SharedWorkflowState>(await f.request(f.admin, address + '/draft', 'PUT',
    {version: created.version, scheme}), 200);
  const lock = await f.db.pool.connect();
  let queued: WorkflowQueued;
  try {
    await lock.query("SELECT pg_advisory_lock(hashtext('workflow.shared.migrations'))");
    queued = await response<WorkflowQueued>(await f.request(f.admin, address + '/publish', 'POST',
      {version: draft.version, moves: {[retired.id]: replacement.id}}), 202);
    assert.equal((await rounds()).find(item => item.id === before!.id)?.state, 'cancelled');
    await rejected(await f.request(f.admin, detail, 'PATCH', {statusId: localDone.id}), 409, 'ISSUE_TRANSITION_UNAVAILABLE');
  } finally {
    await lock.query("SELECT pg_advisory_unlock(hashtext('workflow.shared.migrations'))");
    lock.release();
  }
  await f.waitForWorkflow(queued.migrationId);
  const current = (await rounds()).find(item => item.state === 'pending')!;
  assert.ok(current);
  await rejected(await f.request(f.admin, detail, 'PATCH', {statusId: localDone.id}), 409, 'ISSUE_TRANSITION_UNAVAILABLE');
  await response(await f.request(f.member, approvals + '/' + current.id + '/decision', 'POST', {decision: 'approve'}), 201);
  assert.equal((await response<Issue>(await f.request(f.admin, detail), 200)).statusId, localDone.id);
});

test('W2 workflow import validates JSON structure and references, and valid exports remain attachable', async t => {
  const f = await setup(t);
  const {live} = await f.readWorkflow(f.main.id);
  const route = workflows + '/import';
  const source = {format: 'taskcup-workflow', version: 1, name: 'Контроль пломб', description: '', scheme: live};
  const first = live.workflows[0]!;
  const {rows: [localType]} = await f.db.pool.query<{id: string}>(
    'SELECT id FROM issue_types WHERE project_id=$1 AND is_default', [f.main.id]);
  const {rows: [field]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO customfield_definitions(name,kind,owner_project_id) VALUES('Номер пломбы','text',$1) RETURNING id", [f.main.id]);
  const refs = (types: {id: string; name: string}[]) => ({types, fields: [], resolutions: []});
  const patchTransitions = (patch: Partial<typeof first.transitions[number]>) => ({
    ...live, workflows: live.workflows.map(flow => ({
      ...flow, transitions: flow.transitions.map(edge => ({...edge, ...patch})),
    })),
  });
  const appendWorkflow = (typeId: string) => ({...live, workflows: [...live.workflows, {
    ...first, id: randomUUID(), name: 'Местная приёмка', typeIds: [typeId],
  }]});
  const invalid = {
    'пустой объект': {},
    'отсутствующая схема': {...source, scheme: null},
    'NUL в имени': {...source, name: 'Приёмка\u0000груза'},
    'слишком длинное имя': {...source, name: 'Я'.repeat(5000)},
    'версия строкой': {...source, version: '1'},
    'переход в отсутствующий статус': {...source, scheme: patchTransitions({to: randomUUID()})},
    'отсутствующий начальный статус': {...source, scheme: {...live,
      workflows: [{...first, initialStatusId: randomUUID()}]}},
    'отсутствующий тип задачи': {...source, scheme: appendWorkflow(randomUUID())},
    'локальный тип задачи в общей схеме': {...source, scheme: appendWorkflow(localType!.id)},
    'повторяющиеся ссылки': {...source, references: refs([
      {id: localType!.id, name: 'Упаковка'}, {id: localType!.id, name: 'Пломбирование'},
    ])},
    'отсутствующая резолюция': {...source, scheme: patchTransitions({resolution: randomUUID()})},
    'некорректная резолюция': {...source, scheme: patchTransitions({resolution: 'Доставлено на южный терминал'})},
    'отсутствующее обязательное поле': {...source, scheme: patchTransitions({requiredFields: [randomUUID()]})},
    'локальное обязательное поле': {...source, scheme: patchTransitions({requiredFields: [field!.id]}),
      references: {...refs([]), fields: [{id: field!.id, name: 'Номер пломбы', kind: 'text'}]}},
  };
  for (const [label, input] of Object.entries(invalid)) {
    const res = await f.request(f.admin, route, 'POST', input);
    assert.equal(res.status, 400, label);
    assert.ok((await res.json() as {error?: {code?: string; message?: string}}).error?.message, label);
  }
  await rejected(await f.request(f.admin, route, 'POST', {...source, description: 'Ж'.repeat(3_000_000)}),
    413, 'PAYLOAD_TOO_LARGE');
  await rejected(await f.request(f.admin, route, 'POST', {...source,
    references: refs(Array.from({length: 10_000}, (_, i) => ({id: randomUUID(), name: 'Груз ' + i}))),
  }), 413, 'PAYLOAD_TOO_LARGE');
  await rejected(await f.request(f.admin, route, 'POST', {...source, scheme: {...live,
    statuses: Array.from({length: 5000}, (_, i) => ({...live.statuses[0]!, id: randomUUID(), name: 'Статус ' + i})),
  }}), 413, 'PAYLOAD_TOO_LARGE');
  const deep = JSON.stringify(source).slice(0, -1) + ',"extra":' + '['.repeat(5000) + '0' + ']'.repeat(5000) + '}';
  const raw = await fetch(f.base + route, {
    method: 'POST',
    headers: {cookie: f.admin.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'},
    body: deep,
  });
  await rejected(raw, 400, 'INVALID_INPUT');
  assert.deepEqual((await response<{items: SharedWorkflowState[]}>(await f.request(f.admin, workflows), 200)).items, []);

  const name = 'Контроль пломб <Север>';
  const imported = await response<SharedWorkflowState>(await f.request(f.admin, route, 'POST', {...source, name}), 201);
  const exported = await response<SharedWorkflowExport>(await f.request(f.admin, workflows + '/' + imported.id + '/export'), 200);
  assert.equal(exported.name, name);
  assert.deepEqual(exported.scheme, live);
  await f.waitForWorkflow((await f.attachWorkflow(f.main.id, imported.id)).migrationId);
  const attached = await response<SharedWorkflowAssociation>(await f.request(f.admin, projectWorkflow(f.main.id) + '/scheme'), 200);
  assert.equal(attached.schemeId, imported.id);
  assert.equal(attached.name, name);
});

test('project administrators can read their scheme assignments and system administrators manage both catalogues', async t => {
  const f = await setup(t);
  const own = await f.project('OWNP', f.member);
  const wf = projectWorkflow(own.id) + '/scheme';
  const sec = projectSecurity(own.id);
  const {live} = await f.readWorkflow(f.main.id);
  const workflow = await f.createWorkflow(live, 'Обработка приёмки');
  const level = {id: randomUUID(), name: 'Контроль терминала', principals: ['role:admin']};
  const securityScheme = await response<IssueSecurityScheme>(await f.request(f.admin, security, 'POST',
    {name: 'Доступ к терминалу', description: '', levels: [level], defaultLevelId: null}), 201);
  assert.equal((await response<SharedWorkflowAssociation>(await f.request(f.member, wf), 200)).schemeId, null);
  assert.equal((await response<IssueSecurityAssociation>(await f.request(f.member, sec), 200)).schemeId, null);
  for (const path of [workflows, workflows + '/' + workflow.id, wf + '/export',
    wf + '/impact?schemeId=' + workflow.id, security, security + '/' + securityScheme.id,
    sec + '/impact?schemeId=' + securityScheme.id, projectSecurity(f.main.id), projectWorkflow(f.main.id) + '/scheme'])
    await rejected(await f.request(f.member, path), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, wf, 'PUT', {schemeId: workflow.id}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, sec, 'PUT', {schemeId: securityScheme.id}), 403, 'FORBIDDEN');
  const missingProject = randomUUID();
  for (const [path, missing] of [[wf, projectWorkflow(missingProject) + '/scheme'], [sec, projectSecurity(missingProject)]] as const) {
    assert.deepEqual(await response(await f.request(f.outsider, path), 404),
      await response(await f.request(f.outsider, missing), 404));
  }

  const options = [
    {catalogue: workflows, project: wf, scheme: workflow},
    {catalogue: security, project: sec, scheme: securityScheme},
  ];
  for (const {catalogue, project, scheme} of options) {
    const listed = await response<{items: {id: string}[]}>(await f.request(f.admin, catalogue), 200);
    assert.ok(listed.items.some(item => item.id === scheme.id));
    assert.equal((await response<{id: string}>(await f.request(f.admin, catalogue + '/' + scheme.id), 200)).id, scheme.id);
    await response(await f.request(f.admin, project + '/impact?schemeId=' + scheme.id), 200);
    await rejected(await f.request(f.admin, project + '/impact?schemeId=мусор'), 400, 'INVALID_INPUT');
  }
  assert.deepEqual((await response<SharedWorkflowExport>(await f.request(f.admin, wf + '/export'), 200))
    .scheme.statuses.map(status => status.name), live.statuses.map(status => status.name));
  await f.waitForWorkflow((await f.attachWorkflow(own.id, workflow.id)).migrationId);
  await response(await f.request(f.admin, sec, 'PUT', {schemeId: securityScheme.id}), 200);
  assert.equal((await response<SharedWorkflowAssociation>(await f.request(f.member, wf), 200)).schemeId, workflow.id);
  assert.equal((await response<IssueSecurityAssociation>(await f.request(f.member, sec), 200)).schemeId, securityScheme.id);
});
