import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import type {DeliveredEvent, Issue, IssueOptions, Page, SiteSettings, WorkflowState} from '@taskcup/shared';
import {NotificationDelivery} from '../src/modules/notifications';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

const site = '/admin/settings';
const issuePath = (issue: Issue) => '/issues/' + issue.key;
const disabled = (result: Response) => rejected(result, 409, 'SITE_FEATURE_DISABLED');

async function setup(t: TestContext) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  async function configure(patch: Partial<Pick<SiteSettings, 'features'|'advanced'>>) {
    const value = await response<SiteSettings>(await f.request(f.admin, site), 200);
    await response(await f.request(f.admin, site, 'PATCH', {
      version: value.version,
      ...(patch.features && {features: {...value.features, ...patch.features}}),
      ...(patch.advanced && {advanced: {...value.advanced, ...patch.advanced}}),
    }), 200);
  }
  const setFeature = async (key: keyof SiteSettings['features'], enabled: boolean) => {
    const {features} = await response<SiteSettings>(await f.request(f.admin, site), 200);
    await configure({features: {...features, [key]: enabled}});
  };
  async function create(title: string, fields: Partial<Issue> = {}) {
    return response<Issue>(await f.request(f.member, f.list, 'POST', {title, ...fields}), 201);
  }
  return {...f, configure, setFeature, create};
}

test('voting off rejects new votes and preserves previous votes through re-enable', async t => {
  const f = await setup(t);
  const first = await f.create('Приёмка грузов при перебоях связи');
  const second = await f.create('Сверка остатков после инвентаризации');
  const votes = issuePath(first) + '/votes';
  await response(await f.request(f.viewer, votes, 'PUT'), 200);
  await f.setFeature('voting', false);
  await disabled(await f.request(f.viewer, issuePath(second) + '/votes', 'PUT'));
  await rejected(await f.request(f.member, votes, 'PUT', {unexpected: 'голос'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.outsider, votes, 'PUT'), 404, 'NOT_FOUND');
  assert.equal((await response<{count:number}>(await f.request(f.viewer, votes), 200)).count, 1);
  await f.setFeature('voting', true);
  await response(await f.request(f.viewer, issuePath(second) + '/votes', 'PUT'), 200);
});

test('watching off pauses automatic watchers and rejects direct and delegated new watchers', async t => {
  const f = await setup(t);
  const first = await f.create('Проверить паспорт новой лебёдки');
  const firstWatchers = issuePath(first) + '/watchers';
  assert.equal((await response<{watching:boolean}>(await f.request(f.member, firstWatchers), 200)).watching, true);
  await f.setFeature('watching', false);
  const second = await f.create('Проверить пломбы в оптовом складе');
  const watchers = issuePath(second) + '/watchers';
  assert.equal((await response<{count:number}>(await f.request(f.member, watchers), 200)).count, 0);
  await response(await f.request(f.member, issuePath(second) + '/comments', 'POST', {body: 'Замену оформим завтра утром.'}), 201);
  await disabled(await f.request(f.viewer, watchers, 'PUT'));
  await disabled(await f.request(f.admin, watchers + '/' + f.viewer.id, 'PUT'));
  await rejected(await f.request(f.admin, watchers + '/bad-id', 'PUT'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.outsider, watchers, 'PUT'), 404, 'NOT_FOUND');
  assert.equal((await response<{count:number}>(await f.request(f.member, watchers), 200)).count, 0);
  await f.setFeature('watching', true);
  await response(await f.request(f.viewer, watchers, 'PUT'), 200);
  assert.equal((await response<{count:number}>(await f.request(f.member, firstWatchers), 200)).count, 1);
});

test('disabling unassigned uses the project lead fallback and keeps historical issues editable', async t => {
  const f = await setup(t);
  const old = await f.create('Списание тары без назначенного исполнителя', {assigneeId: null});
  await f.setFeature('unassigned', false);
  await disabled(await f.request(f.member, f.list, 'POST', {title: 'Проверить обрешётку', assigneeId: null}));
  const fallback = await f.create('Входной осмотр возвратной тары');
  assert.equal(fallback.assigneeId, f.admin.id);
  await disabled(await f.request(f.member, issuePath(fallback), 'PATCH', {assigneeId: null}));
  await rejected(await f.request(f.member, issuePath(fallback), 'PATCH', {assigneeId: 'ручное назначение'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.outsider, issuePath(fallback), 'PATCH', {assigneeId: null}), 404, 'NOT_FOUND');
  const edited = await response<Issue>(await f.request(f.member, issuePath(old), 'PATCH', {title: 'Уточнённый отчёт по списанию'}), 200);
  assert.equal(edited.assigneeId, null);
  await f.setFeature('unassigned', true);
  await response(await f.request(f.member, issuePath(fallback), 'PATCH', {assigneeId: null}), 200);
});

test('subtasks off prevents creation and conversion while existing subtasks can be edited', async t => {
  const f = await setup(t);
  const {types} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const subtask = types.find(type => type.subtask)!;
  const parent = await f.create('Упаковка и перевозка нового оборудования');
  const draft = {typeId: subtask.id, parentId: parent.id};
  const existing = await f.create('Сверить габариты упаковки', draft);
  const normal = await f.create('Заказать дополнительную упаковку');
  await f.setFeature('subtasks', false);
  await disabled(await f.request(f.member, f.list, 'POST', {...draft, title: 'Проверить прокладки под стропы'}));
  await disabled(await f.request(f.member, issuePath(normal), 'PATCH', draft));
  await rejected(await f.request(f.member, f.list, 'POST', {...draft, title: 'Мусорное поле', parentId: 'склад'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.outsider, issuePath(existing)), 404, 'NOT_FOUND');
  await response(await f.request(f.member, issuePath(existing), 'PATCH', {title: 'Пересчитать габариты упаковки'}), 200);
  const children = await response<Page<Issue>>(await f.request(f.member, issuePath(parent) + '/subtasks'), 200);
  assert.deepEqual(children.items.map(item => item.id), [existing.id]);
  await f.setFeature('subtasks', true);
  await response(await f.request(f.member, issuePath(normal), 'PATCH', draft), 200);
});

test('issue linking off permits reading and removing existing relationships while blocking new links', async t => {
  const f = await setup(t);
  const source = await f.create('Уточнить план перевозок на Северный склад');
  const target = await f.create('Получить допуск на территорию склада');
  const path = issuePath(source) + '/links';
  const {id} = await response<{id:string}>(await f.request(f.member, path, 'POST', {targetKey: target.key, type: 'blocks'}), 201);
  const remote = issuePath(source) + '/remote-links';
  const waybill = {globalId: 'waybill-201', object: {url: 'https://warehouse.example.test/201', title: 'Накладная №201'}};
  const existing = await response<{id:string}>(await f.request(f.member, remote, 'POST', waybill), 201);
  await f.setFeature('links', false);
  await disabled(await f.request(f.member, remote, 'POST', {...waybill, globalId: 'waybill-202'}));
  await response(await f.request(f.viewer, remote + '/' + existing.id), 200);
  await disabled(await f.request(f.member, path, 'POST', {targetKey: target.key, type: 'duplicates'}));
  await rejected(await f.request(f.member, path, 'POST', {targetKey: 'SHIP-72071', type: 'blocks'}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, path, 'POST', {targetKey: '???', type: 'blocks'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.outsider, path, 'POST', {targetKey: target.key, type: 'blocks'}), 404, 'NOT_FOUND');
  assert.deepEqual((await response<Page<{id:string}>>(await f.request(f.viewer, path), 200)).items.map(item => item.id), [id]);
  await response(await f.request(f.member, path + '/' + id, 'DELETE'), 204);
  await f.setFeature('links', true);
  await response(await f.request(f.member, path, 'POST', {targetKey: target.key, type: 'duplicates'}), 201);
});

test('attachment switches and size limits apply to writes while preserving existing downloads', async t => {
  const f = await setup(t);
  const issue = await f.create('Приложить отчёт по приёмке оборудования');
  const path = issuePath(issue) + '/attachments';
  function upload(actor: IssueTestUser, bytes: number, field = 'file') {
    const form = new FormData();
    form.set(field, new Blob([new Uint8Array(bytes).fill(97)]), 'акт приёмки оборудования.txt');
    return fetch(f.base + path, {
      method: 'POST', headers: {cookie: actor.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1'}, body: form,
    });
  }
  const {id} = await response<{id:string}>(await upload(f.member, 1_048_577), 201);
  const {advanced} = await response<SiteSettings>(await f.request(f.admin, site), 200);
  await f.configure({advanced: {...advanced, attachmentMaxMiB: 1}});
  await rejected(await upload(f.member, 1_048_577), 413, 'PAYLOAD_TOO_LARGE');
  await rejected(await upload(f.member, 5, 'wrong-field'), 400, 'INVALID_INPUT');
  await response(await upload(f.member, 1_048_576), 201);
  await f.setFeature('attachments', false);
  await disabled(await upload(f.member, 100));
  await rejected(await upload(f.outsider, 100), 404, 'NOT_FOUND');
  assert.equal((await f.request(f.viewer, path + '/' + id)).status, 200);
  await response(await f.request(f.member, path + '/' + id, 'DELETE'), 204);
  await f.setFeature('attachments', true);
  const added = await response<{size:number}>(await upload(f.member, 100), 201);
  assert.equal(added.size, 100);
});

test('project key policy rejects new nonconforming keys and preserves existing projects', async t => {
  const f = await setup(t);
  const create = (key: string, actor = f.admin) => f.request(actor, '/projects', 'POST', {name: 'Контроль заявок на отгрузку', key});
  const {id} = await response<{id:string}>(await create('QA12'), 201);
  const {advanced} = await response<SiteSettings>(await f.request(f.admin, site), 200);
  await f.configure({advanced: {...advanced, projectKeyMaxLength: 3, projectKeyFormat: 'letters'}});
  for (const key of ['QA1', 'STORE', 'ИНВ'])
    await rejected(await create(key), 400, 'INVALID_INPUT');
  await rejected(await create('ABC', f.member), 403, 'FORBIDDEN');
  await response(await create('ABC'), 201);
  const legacy = await response<{key:string}>(await f.request(f.admin, '/projects/' + id), 200);
  assert.equal(legacy.key, 'QA12');
});

test('unassigned off rolls back a workflow transition whose post-function clears an assignee', async t => {
  const f = await setup(t);
  const route = '/projects/' + f.main.id + '/workflow';
  const initial = await response<WorkflowState>(await f.request(f.admin, route), 200);
  const draft = structuredClone(initial.live);
  const todo = draft.statuses.find(status => status.category === 'todo')!;
  const done = draft.statuses.find(status => status.category === 'done')!;
  draft.workflows[0]!.transitions = [{from: todo.id, to: done.id, name: 'Закрыть внутреннюю проверку', assignment: 'clear'}];
  const edited = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version: initial.version, scheme: draft}), 200);
  await response(await f.request(f.admin, route + '/publish', 'POST', {version: edited.version}), 200);
  const issue = await f.create('Проверить комплектность погрузочного оборудования', {assigneeId: f.member.id});
  const issueRoute = issuePath(issue);
  await f.setFeature('unassigned', false);
  await disabled(await f.request(f.member, issueRoute, 'PATCH', {statusId: done.id}));
  const previous = await response<Issue>(await f.request(f.member, issueRoute), 200);
  assert.equal(previous.assigneeId, f.member.id);
  assert.equal(previous.statusId, todo.id);
  await f.setFeature('unassigned', true);
  const completed = await response<Issue>(await f.request(f.member, issueRoute, 'PATCH', {statusId: done.id}), 200);
  assert.equal(completed.assigneeId, null);
  assert.equal(completed.statusId, done.id);
});

test('disabling watching while delivery is pending suppresses watcher notifications until re-enabled', async t => {
  const f = await setup(t);
  const client = await f.db.pool.connect();
  const lock = "hashtextextended('notifications.deliver',834275)";
  const count = async () =>
    (await response<{count:number}>(await f.request(f.viewer, '/notifications/unread-count'), 200)).count;

  async function deliverPendingComment(commentId: string) {
    const {rows: [event]} = await f.db.pool.query<DeliveredEvent>(
      "SELECT id,type,payload FROM outbox_events WHERE type='issue.commented' AND payload->>'commentId'=$1", [commentId]);
    assert.ok(event);
    await f.app.get(NotificationDelivery).deliver(event);
    const {rowCount} = await f.db.pool.query(
      'SELECT FROM notification_changes WHERE event_id=$1 AND user_id=$2', [event.id, f.viewer.id]);
    return rowCount;
  }

  try {
    // Pause before creating the issue: the creation event also reads the live watcher list.
    await client.query('SELECT pg_advisory_lock(' + lock + ')');
    const issue = await f.create('Контроль температурных датчиков грузового отсека');
    const url = issuePath(issue);
    await response(await f.request(f.viewer, url + '/watchers', 'PUT'), 200);
    const first = await response<{id:string}>(
      await f.request(f.member, url + '/comments', 'POST', {body: 'Первая запись калибровки.'}), 201);
    await f.setFeature('watching', false);
    assert.equal(await deliverPendingComment(first.id), 0);
    assert.equal(await count(), 0);

    await f.setFeature('watching', true);
    const second = await response<{id:string}>(
      await f.request(f.member, url + '/comments', 'POST', {body: 'Температурные датчики откалиброваны.'}), 201);
    assert.equal(await deliverPendingComment(second.id), 1);
    assert.equal(await count(), 1);
  } finally {
    await client.query('SELECT pg_advisory_unlock(' + lock + ')');
    client.release();
  }
});
