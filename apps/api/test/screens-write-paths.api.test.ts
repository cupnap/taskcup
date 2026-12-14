import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {AutomationStep, Board, Issue, IssueOptions, IssueScreens, Screen, VersionTransfer, WorkflowState} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {IssueActivity, IssueReader, Issues, IssueTransitions} from '../src/modules/issues';
import {QueryService} from '../src/modules/query';
import {RuleInterpreter} from '../src/modules/automation/interpreter';
import {AutomationRules} from '../src/modules/automation/rules';
import {ChatBot} from '../src/modules/chat/bot';
import type {ChatOrigin} from '../src/modules/chat/directory';
import {waitForVersionTransfer} from './fixtures/version-transfer';
import {issueToolClient} from './mcp-issues-client';
import {issueFixture, rejected, response} from './issues-fixture';

type Entry = {id: string; version: number};
const adminPath = '/admin/screens/';

async function setup(t: TestContext) {
  const f = await issueFixture(t);
  const owner = await f.user('Администратор экранов поставки');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [owner.id]);
  const project = '/projects/' + f.main.id;
  const options = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const create = (title: string, fields: object = {}) =>
    f.request(f.member, f.list, 'POST', {title, ...fields}).then(result => response<Issue>(result, 201));
  const get = (issue: Issue) => f.request(f.member, '/issues/' + issue.key).then(result => response<Issue>(result, 200));
  const entry = async (kind: string, payload: object) => response<Entry>(await f.request(owner, adminPath + kind, 'POST', payload), 201);
  const screen = (name: string, fields: string[], required: string[] = []) => entry('screens', {
    name, description: '', tabs: [{id: randomUUID(), name: 'Данные доставки', fields}], required,
  });
  async function configure(defaultScreenId: string, version = 0, suffix = '', override?: {typeId: string; screenId: string}) {
    const ops = await entry('screen-schemes', {name: 'Операции склада ' + suffix, description: '', defaultScreenId});
    const alternate = override && await entry('screen-schemes', {
      name: 'Исключение для типа ' + suffix, description: '', defaultScreenId: override.screenId,
    });
    const scheme = await entry('type-screen-schemes', {
      name: 'Виды поставок ' + suffix, description: '', defaultSchemeId: ops.id,
      mappings: override && alternate ? [{typeId: override.typeId, schemeId: alternate.id}] : [],
    });
    await response(await f.request(f.admin, project + '/screens/scheme', 'PUT', {schemeId: scheme.id, version}), 200);
    return {ops, scheme};
  }
  async function publish(screenFields: {screenId?: string; screenFields?: string[]; requiredFields?: string[]}) {
    const done = options.statuses.find(status => status.category === 'done')!;
    const path = project + '/workflow';
    const state = await response<WorkflowState>(await f.request(f.admin, path), 200);
    const edge = state.live.workflows[0]!.transitions.find(edge => edge.to === done.id)!;
    Object.assign(edge, screenFields);
    const draft = await response<WorkflowState>(await f.request(f.admin, path + '/draft', 'PUT', {
      version: state.version, scheme: state.live,
    }), 200);
    await response(await f.request(f.admin, path + '/publish', 'POST', {version: draft.version}), 200);
    return {done, edge};
  }
  return {...f, owner, project, options, create, get, screen, configure, publish};
}

test('bulk board version assignment respects the same edit screen as REST and bearer', async t => {
  const f = await setup(t);
  const one = await f.create('Сверить накладную терминала');
  const anotherType = f.options.types.find(type => !type.isDefault && !type.epic && !type.subtask)!;
  const two = await f.create('Проверить тарифы перевозчика', {typeId: anotherType.id});
  const {id: board} = await response<Board>(await f.request(f.admin, f.project + '/boards', 'POST', {
    name: 'Складская логистика', kind: 'scrum',
  }), 201);
  const {id: versionId} = await response<Entry>(await f.request(f.admin, f.project + '/versions', 'POST', {
    name: 'Маршруты 3.17',
  }), 201);
  const screen = await f.screen('Ограниченная правка', ['title']);
  await f.configure(screen.id);
  const path = '/issues/' + one.key;
  const patch = {extensions: {fixVersions: [versionId]}};
  await rejected(await f.request(f.member, path, 'PATCH', patch), 400, 'SCREEN_FIELD_UNAVAILABLE');
  const {secret} = await response<{secret: string}>(await f.request(f.member, '/profile/tokens', 'POST', {
    name: 'Проверка операций терминала', scopes: ['write'],
  }), 201);
  await rejected(await fetch(f.base + path, {
    method: 'PATCH', headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'}, body: JSON.stringify(patch),
  }), 400, 'SCREEN_FIELD_UNAVAILABLE');
  const bulk = await f.request(f.member, '/boards/' + board + '/version', 'POST', {issueIds: [one.id, two.id], versionId});
  const issues = [await f.get(one), await f.get(two)];
  const stored = issues.map(issue => issue.extensions?.fixVersions ?? []);
  t.diagnostic(JSON.stringify({rest: 400, bearer: 400, bulk: bulk.status, stored}));
  assert.deepEqual({status: bulk.status, stored}, {status: 400, stored: [[], []]});
  await rejected(bulk, 400, 'SCREEN_FIELD_UNAVAILABLE');
  const boardPath = '/boards/' + board + '/version';
  await rejected(await f.request(f.member, boardPath, 'POST', {issueIds: [one.id, randomUUID()], versionId}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, boardPath, 'POST', {issueIds: ['bad-id'], versionId}), 400, 'INVALID_INPUT');
  const allowed = await f.screen('Назначение версии', ['title', 'fixVersions'], ['fixVersions']);
  await f.configure(allowed.id, 1, 'Версии по типу', {typeId: anotherType.catalogueId!, screenId: screen.id});
  await rejected(await f.request(f.member, boardPath, 'POST', {issueIds: [one.id, two.id], versionId}), 400, 'SCREEN_FIELD_UNAVAILABLE');
  assert.deepEqual((await f.get(one)).extensions?.fixVersions ?? [], []);
  await f.configure(allowed.id, 2, 'Версии');
  await response(await f.request(f.member, boardPath, 'POST', {issueIds: [one.id, two.id], versionId}), 204);
  await rejected(await f.request(f.member, boardPath, 'POST', {issueIds: [one.id, two.id], versionId: null}), 422, 'SCREEN_FIELD_REQUIRED');
  assert.deepEqual((await f.get(one)).extensions?.fixVersions, [versionId]);
  assert.deepEqual((await f.get(two)).extensions?.fixVersions, [versionId]);
});

test('board bulk epic assignment and dedicated security endpoint respect the edit screen', async t => {
  const f = await setup(t);
  const one = await f.create('Рассчитать страховой тариф');
  const two = await f.create('Проверить пломбы');
  const epic = await f.create('Северный терминал', {typeId: f.options.types.find(type => type.epic)!.id});
  const board = await response<Board>(await f.request(f.admin, f.project + '/boards', 'POST', {
    name: 'Терминал', kind: 'scrum',
  }), 201);
  const level = await response<Entry>(await f.request(f.admin, f.project + '/permission-levels', 'POST', {
    name: 'Владельцы заявок', principals: ['role:admin', 'role:member'],
  }), 201);
  await f.configure((await f.screen('Только номер заявки', ['title'])).id);
  await rejected(await f.request(f.member, '/boards/' + board.id + '/epic', 'POST', {
    issueIds: [one.id, two.id], epicId: epic.id,
  }), 400, 'SCREEN_FIELD_UNAVAILABLE');
  await rejected(await f.request(f.admin, '/issues/' + one.key + '/security', 'PUT', {levelId: level.id}), 400, 'SCREEN_FIELD_UNAVAILABLE');
  for (const issue of [one, two]) {
    const after = await f.get(issue);
    assert.equal(after.parentId, null);
    assert.equal(after.extensions?.securityLevelId, undefined);
  }
});

test('ordinary creation cannot link a standard issue to an epic when parent is off the create screen', async t => {
  const f = await setup(t);
  const epic = await f.create('Северный терминал', {typeId: f.options.types.find(type => type.epic)!.id});
  await f.configure((await f.screen('Только номер заявки', ['title'])).id);
  const result = await f.request(f.member, f.list, 'POST', {title: 'Рассчитать страховой тариф', parentId: epic.id});
  const body = await result.json() as Partial<Issue>;
  t.diagnostic(JSON.stringify({status: result.status, linked: body.parentId === epic.id}));
  assert.equal(result.status, 400);
  const parent = await f.create('Сверить расчёт');
  const subtask = f.options.types.find(type => type.subtask)!;
  const child = await f.create('Проверить входные данные', {parentId: parent.id, typeId: subtask.id});
  assert.equal(child.parentId, parent.id);
  await f.configure((await f.screen('Заявка со связью с эпиком', ['title', 'parentId'])).id, 1, 'Эпики');
  assert.equal((await f.create('Согласовать ставку', {parentId: epic.id})).parentId, epic.id);
});

test('workflow state and automation cannot skip a reusable screen with a missing required value', async t => {
  const f = await setup(t);
  const issue = await f.create('Проверить сроки поставки');
  const screen = await f.screen('Дата контрольной отгрузки', ['dueDate'], ['dueDate']);
  const {done, edge} = await f.publish({screenId: screen.id});
  const board = await response<Board>(await f.request(f.admin, f.project + '/boards', 'POST', {
    name: 'Правила отгрузки', kind: 'scrum',
  }), 201);
  const columnId = board.columns.find(column => column.statusIds.includes(done.id))!.id;
  const move = await f.request(f.member, '/boards/' + board.id + '/move', 'POST', {
    version: board.version, issueIds: [issue.id], statusId: done.id, columnId,
  });
  const {error} = await response<{error: {code: string; details: {transition: object}}}>(move, 422);
  assert.equal(error.code, 'WORKFLOW_REQUIRED_FIELD');
  assert.ok(error.details.transition);
  const actor = {id: f.admin.id, sysadmin: false, sessionId: ''};
  const transitions = f.app.get(IssueTransitions);
  assert.equal(await transitions.transitionNamed(issue, edge.name, actor), 'required_fields');
  const engine = new RuleInterpreter(f.app.get(AccessService), f.app.get(IssueReader), f.app.get(Issues),
    f.app.get(IssueActivity), transitions, f.app.get(QueryService));
  const rules = f.app.get(AutomationRules);
  async function automate(name: string, steps: AutomationStep[]) {
    const rule = await rules.save(actor, f.main.id, {name, steps, trigger: {kind: 'manual', inputs: []},
      enabled: true, notifyOnError: true});
    return f.db.transaction(tx => engine.execute(tx, rule, actor, {
      issueId: issue.id, projectId: f.main.id, initiatorId: f.member.id, context: {inputs: {}},
    }, 100));
  }
  await assert.rejects(automate('Завершение поставки', [{kind: 'transition', statusId: done.id}]), {
    response: {error: {code: 'WORKFLOW_REQUIRED_FIELD', message: 'Complete the required transition field', details: {field: 'dueDate'}}},
  });
  const path = '/issues/' + issue.key;
  await rejected(await f.request(f.member, path, 'PATCH', {statusId: done.id}), 422, 'WORKFLOW_REQUIRED_FIELD');
  assert.equal((await f.get(issue)).statusId, issue.statusId);
  const restrictive = await f.screen('Карточка без даты', ['title']);
  await f.configure(restrictive.id);
  await assert.rejects(automate('Уточнение даты поставки', [{kind: 'edit', fields: {dueDate: '2027-04-09'}}]), {
    response: {error: {code: 'SCREEN_FIELD_UNAVAILABLE', message: 'Field is unavailable on this screen', details: {field: 'dueDate'}}},
  });
  const saved = await response<Issue>(await f.request(f.member, path, 'PATCH', {statusId: done.id, dueDate: '2027-04-09'}), 200);
  assert.equal(saved.statusId, done.id);
  assert.equal(saved.dueDate, '2027-04-09');
});

test('pins stay personal: another actor pinning does not change my pins', async t => {
  const f = await setup(t);
  const issue = await f.create('Карточка контрольной приёмки');
  const cards = '/issues/' + issue.key + '/screens';
  const before = await response<IssueScreens>(await f.request(f.member, cards), 200);
  const adminPins = await f.request(f.admin, cards + '/pins', 'PUT', {version: 0, fields: ['dueDate']});
  const after = await response<IssueScreens>(await f.request(f.member, cards), 200);
  const own = await response<IssueScreens>(await f.request(f.admin, cards), 200);
  t.diagnostic(JSON.stringify({adminPut: adminPins.status, adminPins: own.pins, memberBefore: before.pins, memberAfter: after.pins}));
  assert.deepEqual(after.pins, before.pins);
});

test('deleting a global custom field placed on a screen keeps the screen editable', async t => {
  const f = await setup(t);
  const field = await response<{id: string}>(await f.request(f.owner, '/custom-fields', 'POST', {name: 'Код пломбы', kind: 'text'}), 201);
  const screen = await f.screen('Пломбы', ['title', field.id], [field.id]);
  const another = await f.screen('Приёмка', [field.id], [field.id]);
  const screenPath = adminPath + 'screens/' + screen.id;
  const del = await f.request(f.owner, '/custom-fields/' + field.id + '?confirm=true', 'DELETE');
  assert.equal(del.status, 204);
  const current = await response<Screen>(await f.request(f.owner, screenPath), 200);
  const pruned = await response<Screen>(await f.request(f.owner, adminPath + 'screens/' + another.id), 200);
  const update = await f.request(f.owner, screenPath, 'PATCH', {
    name: 'Пломбы и печати', description: '', version: current.version,
    tabs: [{...current.tabs[0], fields: ['title', field.id]}], required: [field.id],
  });
  t.diagnostic(JSON.stringify({deleteField: del.status, tabsAfter: current.tabs, update: update.status}));
  const saved = await response<Screen & {warnings: {code: string; fields: string[]}[]}>(update, 200);
  assert.equal(current.version, screen.version);
  assert.deepEqual(current.tabs[0]!.fields, ['title']);
  assert.deepEqual(pruned.tabs[0]!.fields, []);
  assert.deepEqual([current.required, pruned.required, saved.required], [[], [], []]);
  assert.deepEqual(saved.tabs, current.tabs);
  assert.deepEqual(saved.warnings, [{code: 'SCREEN_FIELDS_REMOVED', fields: [field.id]}]);
});

test('a queued custom field deletion removes requirements and prevents a stale screen from restoring them', async t => {
  const f = await setup(t);
  const field = await response<Entry>(await f.request(f.owner, '/custom-fields', 'POST', {name: 'Пломба контейнера', kind: 'text'}), 201);
  const screen = await f.screen('Сверка пломб', ['title', field.id], [field.id]);
  const extensions = {customFields: {[field.id]: 'Склад-1129/44'}};
  const issue = await f.create('Проверить пломбу контейнера', {extensions});
  const path = adminPath + 'screens/' + screen.id;
  const pending = () => f.db.pool.query<{state: string}>('SELECT state FROM customfield_transfers WHERE field_id=$1', [field.id]);
  const lock = await f.db.pool.connect();
  try {
    await lock.query("SELECT pg_advisory_lock(hashtext('customfields.transfers'))");
    await response(await f.request(f.owner, '/custom-fields/' + field.id + '?confirm=true', 'DELETE'), 204);
    assert.equal((await pending()).rows[0]?.state, 'queued');
    const pruned = await response<Screen>(await f.request(f.owner, path), 200);
    assert.deepEqual(pruned.required, []);
    const saved = await response<Screen & {warnings: {code: string; fields: string[]}[]}>(await f.request(f.owner, path, 'PATCH', {
      name: 'Сверка первой партии', description: '', version: screen.version, tabs: pruned.tabs, required: [field.id],
    }), 200);
    assert.deepEqual(saved.warnings, [{code: 'SCREEN_FIELDS_REMOVED', fields: [field.id]}]);
    await rejected(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {
      extensions: {customFields: {[field.id]: 'Склад-1129/45'}},
    }), 409, 'CUSTOMFIELD_TRANSFER_PENDING');
  } finally {
    await lock.query("SELECT pg_advisory_unlock(hashtext('customfields.transfers'))");
    lock.release();
  }
  const deadline = Date.now() + 5000;
  while ((await pending()).rows[0]?.state !== 'completed' && Date.now() < deadline) await delay(50);
  assert.equal((await pending()).rows[0]?.state, 'completed');
  const final = await response<Screen>(await f.request(f.owner, path), 200);
  assert.deepEqual(final.tabs[0]!.fields, ['title']);
  assert.deepEqual(final.required, []);
});

test('deleting an assigned type screen scheme answers 409, not 500', async t => {
  const f = await setup(t);
  const screen = await f.screen('Минимальная карточка', ['title']);
  const {ops, scheme} = await f.configure(screen.id);
  const del = await f.request(f.owner, adminPath + 'type-screen-schemes/' + scheme.id + '?version=' + scheme.version, 'DELETE');
  const delOps = await f.request(f.owner, adminPath + 'screen-schemes/' + ops.id + '?version=' + ops.version, 'DELETE');
  const delScreen = await f.request(f.owner, adminPath + 'screens/' + screen.id + '?version=' + screen.version, 'DELETE');
  t.diagnostic(JSON.stringify({typeScheme: del.status, ops: delOps.status, screen: delScreen.status}));
  assert.deepEqual([del.status, delOps.status, delScreen.status], [409, 409, 409]);
});

test('read token cannot pin and write token cannot configure project screens', async t => {
  const f = await setup(t);
  const issue = await f.create('Проверить доступ токенов');
  const token = async (scopes: string[], who = f.member) => (await response<{secret: string}>(await f.request(who, '/profile/tokens', 'POST', {
    name: 'Токен ' + scopes.join(','), scopes,
  }), 201)).secret;
  const read = await token(['read']);
  const write = await token(['write'], f.admin);
  const call = (secret: string, path: string, method: string, body: object) => fetch(f.base + path, {
    method, headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'}, body: JSON.stringify(body)});
  const pin = await call(read, '/issues/' + issue.key + '/screens/pins', 'PUT', {version: 0, fields: ['dueDate']});
  const layout = await call(write, f.project + '/screens/layout/' + issue.typeId, 'PUT', {version: 0, fields: [{field: 'dueDate', section: 'empty'}]});
  t.diagnostic(JSON.stringify({readPin: pin.status, writeLayout: layout.status}));
  assert.deepEqual([pin.status, layout.status], [403, 403]);
});


test('Kanban release assigns completed issues even when Fix versions is absent from the edit screen', async t => {
  const f = await setup(t);
  const completed = await f.create('Закрыть поставку на северный терминал');
  const open = await f.create('Согласовать следующую партию');
  const board = await response<Board>(await f.request(f.admin, f.project + '/boards', 'POST', {
    name: 'Поставки терминала', kind: 'kanban',
  }), 201);
  const done = f.options.statuses.find(status => status.category === 'done')!;
  await response(await f.request(f.member, '/issues/' + completed.key, 'PATCH', {statusId: done.id}), 200);
  await f.configure((await f.screen('Карточка без версии', ['title'])).id);
  const path = '/boards/' + board.id + '/release';
  await rejected(await f.request(f.member, path, 'POST', {name: 'Терминал 4.1'}), 403, 'FORBIDDEN');
  const release = await response<VersionTransfer>(await f.request(f.admin, path, 'POST', {name: 'Терминал 4.1'}), 202);
  await waitForVersionTransfer(f, f.project + '/versions', release.transferId);
  assert.deepEqual((await f.get(completed)).extensions?.fixVersions, [release.id]);
  assert.deepEqual((await f.get(open)).extensions?.fixVersions ?? [], []);
});

const projectIssues = async (f: Awaited<ReturnType<typeof setup>>) =>
  (await f.db.pool.query<{title: string}>('SELECT title FROM issues WHERE project_id=$1 ORDER BY number', [f.main.id])).rows.map(row => row.title);

test('copies keep source values off the create screen while linked and bulk creation follow it', async t => {
  const f = await setup(t);
  const epic = await f.create('Северный терминал', {typeId: f.options.types.find(type => type.epic)!.id});
  const source = await f.create('Сверить пломбы рефрижератора', {labels: ['пломба'], dueDate: '2027-03-01'});
  await f.configure((await f.screen('Только номер заявки', ['title'])).id);
  const path = '/issues/' + source.key;
  const copy = await response<Issue>(await f.request(f.member, path + '/clone', 'POST', {title: 'Копия сверки пломб'}), 201);
  assert.deepEqual(copy.labels, ['пломба']);
  assert.equal(copy.dueDate, '2027-03-01');
  const part = await response<Issue>(await f.request(f.member, path + '/split', 'POST', {
    title: 'Сверка второй секции', description: 'Вторая секция рефрижератора',
  }), 201);
  assert.deepEqual(part.labels, ['пломба']);
  const before = await projectIssues(f);
  await rejected(await f.request(f.member, path + '/create-linked', 'POST', {
    type: 'relates', issue: {title: 'Заменить пломбу', labels: ['замена']},
  }), 400, 'SCREEN_FIELD_UNAVAILABLE');
  await rejected(await f.request(f.member, '/projects/' + f.main.id + '/issue-ops/bulk-create', 'POST', {
    titles: ['Пломба 1', 'Пломба 2'], parentId: epic.id,
  }), 400, 'SCREEN_FIELD_UNAVAILABLE');
  assert.deepEqual(await projectIssues(f), before);
  await f.configure((await f.screen('Заявка с датой', ['title', 'dueDate'], ['dueDate'])).id, 1, 'Даты');
  await rejected(await f.request(f.member, '/projects/' + f.main.id + '/issue-ops/bulk-create', 'POST', {
    titles: ['Пломба 3', 'Пломба 4'],
  }), 422, 'SCREEN_FIELD_REQUIRED');
  assert.deepEqual(await projectIssues(f), before);
  await response(await f.request(f.member, path + '/create-linked', 'POST', {
    type: 'relates', issue: {title: 'Заменить пломбу', dueDate: '2027-03-02'},
  }), 201);
});

test('MCP issue tools write only fields on the create, edit and transition screens', async t => {
  const f = await setup(t);
  const call = await issueToolClient(f as unknown as Parameters<typeof issueToolClient>[0], f.member);
  const issue = await f.create('Согласовать окно выгрузки');
  await f.configure((await f.screen('Только номер заявки', ['title'])).id);
  const before = await projectIssues(f);
  const created = await call<{code: string; status: number}>('createIssue', {
    projectId: f.main.id, title: 'Окно выгрузки', labels: ['рампа'],
  }, false);
  assert.equal(created.code, 'SCREEN_FIELD_UNAVAILABLE');
  assert.deepEqual(await projectIssues(f), before);
  const edited = await call<{code: string}>('editIssue', {issueKey: issue.key, fields: {dueDate: '2027-05-01'}}, false);
  assert.equal(edited.code, 'SCREEN_FIELD_UNAVAILABLE');
  assert.equal((await f.get(issue)).dueDate, null);
  await call('editIssue', {issueKey: issue.key, fields: {title: 'Окно выгрузки согласовано'}});
  const screen = await f.screen('Дата закрытия заявки', ['dueDate'], ['dueDate']);
  const {done} = await f.publish({screenId: screen.id});
  const moved = await call<{code: string}>('transitionIssue', {issueKey: issue.key, statusId: done.id}, false);
  assert.equal(moved.code, 'WORKFLOW_REQUIRED_FIELD');
  assert.equal((await f.get(issue)).statusId, issue.statusId);
});

test('chat commands report a screen rejection and write nothing', async t => {
  const f = await setup(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const installation = await response<{id: string}>(await f.request(f.admin, '/admin/chat/installations', 'POST', {
    provider: 'teams', name: 'Диспетчерская', tenantId: randomUUID(), appId: randomUUID(), clientSecret: randomUUID(),
  }), 201);
  const bot = f.app.get(ChatBot);
  const origin: ChatOrigin = {installationId: installation.id, personal: true, externalId: 'screens-member', externalUser: 'dir-SCREENS'};
  const code = (await bot.run(origin, randomUUID(), {kind: 'link'})).code;
  await response(await f.request(f.member, '/chat/links', 'POST', {code}), 201);
  const issue = await f.create('Проверить накладную рейса');
  await f.configure((await f.screen('Только номер заявки', ['title'])).id);
  const before = await projectIssues(f);
  const key = (await response<{key: string}>(await f.request(f.admin, '/projects/' + f.main.id), 200)).key;
  const created = await bot.run(origin, randomUUID(), {kind: 'create', project: key, title: 'Задержка рейса', description: 'Водитель сообщил о задержке'});
  assert.equal(created.issue, undefined);
  assert.equal(created.text, 'Откройте задачу в Taskcup и заполните поля, необходимые для этого изменения.');
  assert.deepEqual(await projectIssues(f), before);
  const screen = await f.screen('Дата закрытия заявки', ['dueDate'], ['dueDate']);
  const {done} = await f.publish({screenId: screen.id});
  const moved = await bot.run(origin, randomUUID(), {kind: 'transition', key: issue.key, statusId: done.id});
  assert.equal(moved.issue, undefined);
  assert.equal(moved.text, 'Откройте задачу в Taskcup и заполните поля, необходимые для этого изменения.');
  assert.equal((await f.get(issue)).statusId, issue.statusId);
});
