import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { mentionToken, type ApiErrorBody, type Board, type Dashboard, type DashboardData, type Issue, type IssueTransition, type Notification, type Page, type ProjectNotificationScheme, type Sprint, type WorkflowScheme } from '@taskcup/shared';
import { issueFixture, rejected, response, type IssueTestUser } from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
async function board(f: Fixture) {
  return response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Снабжение складов', kind: 'scrum',
  }), 201);
}
async function field(f: Fixture, name: string, kind: string, options?: string[], typeIds?: string[]) {
  return response<{id: string; options: {id: string; name: string}[]}>(
    await f.request(f.admin, '/projects/' + f.main.id + '/custom-fields', 'POST', {name, kind, options, typeIds}), 201,
  );
}
const customFields = (values: Record<string, unknown>) => ({extensions: {customFields: values}});
const issuePath = (issue: Issue) => '/issues/' + issue.key;
async function notifications(f: Fixture, actor: IssueTestUser) {
  return (await response<Page<Notification>>(await f.request(actor, '/notifications'), 200)).items;
}

async function boardScreen(f: Fixture) {
  const scrum = await board(f);
  const path = '/boards/' + scrum.id + '/move';
  const review = await field(f, 'Акт приёмки', 'text');
  const done = scrum.columns.at(-1)!;
  const statusId = done.statusIds[0]!;
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Принять экспедиторские акты'}), 201);
  const {rows: [state]} = await f.db.pool.query<{live: WorkflowScheme}>('SELECT live FROM workflow_schemes WHERE project_id=$1', [f.main.id]);
  const live = state!.live;
  const edge = live.workflows[0]!.transitions.find(({to}) => to === statusId)!;
  edge.name = 'Подтверждение приёмки';
  edge.screenFields = [review.id, 'description'];
  edge.requiredFields = [review.id];
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id, live]);
  const move = {version: scrum.version, issueIds: [issue.id], columnId: done.id};
  return {scrum, path, review, statusId, issue, edge, move, live};
}

test('board screen uses the issue transition contract and commits status, custom field and scoped mention together', async (t) => {
  const f = await issueFixture(t);
  const {path, review, statusId, issue, edge, move, live} = await boardScreen(f);
  await rejected(await f.request(f.viewer, path, 'POST', move), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, path, 'POST', {...move, issueIds: ['мусор']}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, path, 'POST', {...move, issueIds: [randomUUID()]}), 404, 'NOT_FOUND');
  const failure = await response<ApiErrorBody>(await f.request(f.member, path, 'POST', move), 422);
  assert.equal(failure.error.code, 'WORKFLOW_REQUIRED_FIELD');
  const details = failure.error.details as {issueKey: string; statusId: string; field: string; transition: unknown};
  assert.equal(details.issueKey, issue.key);
  assert.equal(details.statusId, statusId);
  assert.equal(details.field, review.id);
  const screen = (await response<IssueTransition[]>(
    await f.request(f.member, issuePath(issue) + '/transitions'), 200,
  )).find(({id}) => id === statusId)?.screen;
  assert.deepEqual(screen, {name: edge.name, fields: edge.screenFields, required: edge.requiredFields});
  const unchanged = await response<Issue>(await f.request(f.member, issuePath(issue)), 200);
  assert.equal(unchanged.statusId, issue.statusId);
  await response(await f.request(f.viewer, issuePath(issue) + '/watchers', 'PUT'), 200);
  const fields = {
    ...customFields({[review.id]: 'АКТ-947, партия принята'}),
    description: 'Документы проверены ' + mentionToken(f.viewer.id),
    descriptionVersion: unchanged.descriptionVersion,
  };
  const workflow = '/projects/' + f.main.id + '/workflow';
  const state = await response<{version: number}>(await f.request(f.admin, workflow), 200);
  await response(await f.request(f.admin, workflow + '/draft', 'PUT', {version: state.version, scheme: live}), 200);
  await response(await f.request(f.member, path, 'POST', {...move, statusId, fields, transition: details.transition}), 200);
  const saved = await response<Issue>(await f.request(f.member, issuePath(issue)), 200);
  assert.equal(saved.statusId, statusId);
  assert.deepEqual(saved.extensions?.customFields, fields.extensions.customFields);
  for (let attempt = 0; attempt < 200; attempt++) {
    if ((await notifications(f, f.viewer)).some(({changes}) => changes.some(({kind}) => kind === 'mentioned'))) break;
    await delay(25);
  }
  const delivered = (await notifications(f, f.viewer)).find(({issue: item}) => item?.key === issue.key);
  assert.ok(delivered);
  assert.ok(delivered.changes.some(({kind}) => kind === 'mentioned'));
  assert.ok(delivered.changes.some(({kind}) => kind === 'statusChanged'));
  assert.equal(delivered.changes.find(({kind}) => kind === 'updated')?.fieldNames?.['customFields.' + review.id], 'Акт приёмки');
  assert.deepEqual(await notifications(f, f.outsider), []);
});

test('board screen rejects a concurrently moved issue and reports its current status', async (t) => {
  const f = await issueFixture(t);
  const {scrum, path, review, statusId, issue, move} = await boardScreen(f);
  const reply = await response<ApiErrorBody>(await f.request(f.member, path, 'POST', move), 422);
  const {transition} = reply.error.details as {transition: unknown};
  const fields = customFields({[review.id]: 'Экземпляр накладной от первой смены'});
  const request = (snapshot: unknown, actor = f.member) =>
    f.request(actor, path, 'POST', {...move, statusId, fields, transition: snapshot});
  await rejected(await request(transition, f.viewer), 403, 'FORBIDDEN');
  const competing = customFields({[review.id]: 'Оригинал принят второй сменой'});
  await response(await f.request(f.admin, issuePath(issue), 'PATCH', {statusId, ...competing}), 200);

  const conflict = await response<ApiErrorBody>(await request(transition), 409);
  assert.equal(conflict.error.code, 'BOARD_CARD_MOVED');
  assert.deepEqual(conflict.error.details, {
    statusId, statusName: scrum.statuses.find(({id}) => id === statusId)!.name, columnId: scrum.columns.at(-1)!.id,
  });
  const current = await response<Issue>(await f.request(f.member, issuePath(issue)), 200);
  assert.equal(current.statusId, statusId);
  assert.deepEqual(current.extensions?.customFields, competing.extensions.customFields);
  await rejected(await request({statusId: 'мусор'}), 400, 'INVALID_INPUT');
});

test('board screen reports a stale workflow only after the live scheme changes', async (t) => {
  const f = await issueFixture(t);
  const {path, statusId, issue, edge, move, live, review} = await boardScreen(f);
  const reply = await response<ApiErrorBody>(await f.request(f.member, path, 'POST', move), 422);
  const {transition} = reply.error.details as {transition: unknown};
  const workflow = '/projects/' + f.main.id + '/workflow';
  const state = await response<{version: number}>(await f.request(f.admin, workflow), 200);
  edge.name = 'Утвердить новый комплект документов';
  const draft = await response<{version: number}>(await f.request(f.admin, workflow + '/draft', 'PUT', {
    version: state.version, scheme: live,
  }), 200);
  await response(await f.request(f.admin, workflow + '/publish', 'POST', {version: draft.version}), 200);
  await rejected(await f.request(f.member, path, 'POST', {
    ...move, statusId, transition, fields: customFields({[review.id]: 'Согласовано по прежней схеме'}),
  }), 409, 'WORKFLOW_STALE');
  const current = await response<Issue>(await f.request(f.member, issuePath(issue)), 200);
  assert.equal(current.statusId, issue.statusId);
});

test('custom-field distribution and matrix in reports and saved-filter widgets exclude security-hidden issues', async (t) => {
  const f = await issueFixture(t);
  const scrum = await board(f);
  const regions = await field(f, 'Районы погрузки', 'multiselect', ['Север', 'Запад', 'Юг']);
  const carrier = await field(f, 'Перевозчик', 'user');
  const [north, west, south] = regions.options.map(({id}) => id);
  const issue = (title: string, values: Record<string, unknown>) =>
    f.request(f.admin, f.list, 'POST', {title, ...customFields(values)}).then(res => response<Issue>(res, 201));
  await issue('Поставка промтоваров', {[regions.id]: [north, west], [carrier.id]: f.member.id});
  await issue('Накладная без назначенного перевозчика', {});
  const secret = await issue('Закрытая поставка', {[regions.id]: [south], [carrier.id]: f.admin.id});
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Служебная перевозка', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, issuePath(secret) + '/security', 'PUT', {levelId: level.id}), 204);

  const share = {kind: 'project', id: f.main.id};
  const filter = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Поставки', q: 'project = SHIP', share,
  }), 201);
  const [first, second] = [regions, carrier].map(({id}) => 'cf[' + id + ']') as [string, string];
  const report = '/boards/' + scrum.id + '/reports?';
  const matrixQuery = new URLSearchParams({kind: 'matrix', first, second});
  const distributionQuery = new URLSearchParams({kind: 'distribution', field: first});
  const shape = [
    {first: 'Запад', second: 'Ведущий Карандашей', count: 1},
    {first: 'Север', second: 'Ведущий Карандашей', count: 1},
    {first: null, second: null, count: 1},
  ];
  const reportMatrix = await response<{rows: unknown[]}>(await f.request(f.viewer, report + matrixQuery), 200);
  assert.deepEqual(reportMatrix.rows, shape);
  assert.deepEqual((await response<{rows: unknown[]}>(await f.request(f.viewer, report + distributionQuery), 200)).rows, [
    {label: 'Запад', count: 1}, {label: 'Север', count: 1}, {label: null, count: 1},
  ]);
  await rejected(await f.request(f.viewer, report + 'kind=distribution&field=мусор'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, report + 'kind=distribution&field=cf[' + randomUUID() + ']'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.outsider, report + matrixQuery), 404, 'NOT_FOUND');

  const source = {kind: 'filter', id: filter.id};
  const widgets = [
    {id: randomUUID(), column: 0, kind: 'distribution', field: first, chart: 'bar', source},
    {id: randomUUID(), column: 0, kind: 'matrix', first, second, source},
  ];
  const dashboard = await response<Dashboard>(await f.request(f.admin, '/dashboards', 'POST', {name: 'Погрузки', share, widgets}), 201);
  const dataPath = '/dashboards/' + dashboard.id + '/data';
  const visible = await response<DashboardData>(await f.request(f.viewer, dataPath), 200);
  assert.deepEqual(visible.widgets[1]?.rows, shape);
  assert.deepEqual(visible.widgets[0]?.rows, [
    {label: 'Запад', count: 1}, {label: 'Север', count: 1}, {label: null, count: 1},
  ]);
  const all = await response<DashboardData>(await f.request(f.admin, dataPath), 200);
  assert.ok(all.widgets[1]?.rows.some(({first, second}) => first === 'Юг' && second === 'Архивариус Декораций'));
  await rejected(await f.request(f.outsider, dataPath), 404, 'NOT_FOUND');
});

test('sprint start and completion notify board members according to the scheme and conceal the sprint after access loss', async (t) => {
  const f = await issueFixture(t);
  const scrum = await board(f);
  const path = '/boards/' + scrum.id + '/sprints';
  const sprint = await response<Sprint>(await f.request(f.admin, path, 'POST', {name: 'Недельная поставка № 7'}), 201);
  const configuration = '/projects/' + f.main.id + '/notification-scheme';
  const config = await response<ProjectNotificationScheme>(await f.request(f.admin, configuration), 200);
  const version = {schemeId: config.scheme.id, version: config.scheme.version, projectVersion: config.projectVersion};
  await rejected(await f.request(f.viewer, configuration, 'PATCH', {...version, rules: {sprintStarted: ['boardMembers']}}), 403, 'FORBIDDEN');
  await response(await f.request(f.admin, configuration, 'PATCH', {
    ...version, rules: {sprintStarted: ['boardMembers'], sprintCompleted: ['role:member', 'user:' + f.outsider.id]},
  }), 200);
  await rejected(await f.request(f.admin, path + '/мусор/start', 'POST'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, path + '/' + randomUUID() + '/start', 'POST'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, path + '/' + sprint.id + '/start', 'POST'), 403, 'FORBIDDEN');
  await response(await f.request(f.admin, path + '/' + sprint.id + '/start', 'POST'), 200);
  await response(await f.request(f.admin, path + '/' + sprint.id + '/complete', 'POST', {nextSprintId: null}), 200);

  for (let attempt = 0; attempt < 200; attempt++) {
    if ((await notifications(f, f.member)).length === 2) break;
    await delay(25);
  }
  const member = await notifications(f, f.member);
  const viewer = await notifications(f, f.viewer);
  assert.deepEqual(member.map(({changes}) => changes.map(({kind}) => kind)), [['sprintCompleted'], ['sprintStarted']]);
  assert.deepEqual(viewer.map(({changes}) => changes.map(({kind}) => kind)), [['sprintStarted']]);
  assert.deepEqual(await notifications(f, f.admin), []);
  assert.deepEqual(await notifications(f, f.outsider), []);
  const notice = member[0] as Notification & {sprint: {id: string; name: string; boardId: string}};
  assert.equal(notice.sprint.name, sprint.name);
  assert.equal(notice.sprint.id, sprint.id);
  assert.equal(notice.sprint.boardId, scrum.id);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='board.view'");
  const redacted = (await notifications(f, f.viewer))[0] as Notification & {sprint?: unknown};
  assert.equal(redacted.sprint ?? null, null);
  assert.deepEqual(redacted.changes, []);
});
