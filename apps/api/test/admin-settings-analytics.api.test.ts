import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {CustomFieldDefinition, Issue, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const root = '/admin/settings';
const usage = root + '/usage';
const configuration = root + '/configuration';
const clean = (id: string) => configuration + '/fields/' + id;
type Configuration = {id: string; name: string; kind: string; used: boolean; cleanupEligible: boolean; issueCount?: number; lastValueUpdate?: string | null};
type Usage = {activeUsers: number; activeUsers30d: number; projects: number; archivedProjects: number; issues: number; boards: number; dashboards: number};

test('usage statistics include recent users and only visible projects, issues and dashboards', async t => {
  const f = await issueFixture(t);
  const hidden = await f.project('HIDDEN', f.outsider);
  const archived = await f.project('ARCH', f.admin);
  await f.db.pool.query('UPDATE projects SET archived=true WHERE id=$1', [archived.id]);
  await f.db.pool.query('UPDATE users SET sysadmin=true,last_login_at=now() WHERE id=$1', [f.admin.id]);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title:'Открытая заявка'}), 201);
  const secret = await response<Issue>(await f.request(f.outsider, '/projects/' + hidden.id + '/issues', 'POST', {title:'Секретная заявка'}), 201);
  await f.db.pool.query(`INSERT INTO dashboards(owner_id,name,share_kind,columns,widgets)
     VALUES($1,'Рабочая очередь','all',2,'[]'),($2,'Личный план','private',2,'[]')`, [f.admin.id, f.outsider.id]);
  await rejected(await f.request(f.admin, '/issues/' + secret.key), 404, 'NOT_FOUND');
  await response(await f.request(f.admin, '/issues/' + issue.key), 200);
  await rejected(await f.request(f.member, usage), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, usage + '?date=never'), 400, 'INVALID_INPUT');
  const read = await response<Usage>(await f.request(f.admin, usage), 200);
  assert.equal(read.activeUsers, 4);
  assert.equal(read.activeUsers30d, 4);
  assert.equal(read.projects, 2);
  assert.equal(read.archivedProjects, 1);
  assert.equal(read.issues, 1);
  assert.equal(read.dashboards, 2, 'the shared dashboard and the built-in system dashboard');
  const token = async (scope: string) => response<{secret: string}>(await f.request(f.admin, '/profile/tokens', 'POST', {
    name: 'Статистика перевозок', scopes: [scope],
  }), 201);
  const readOnly = await token('read');
  const system = await token('system:admin');
  const api = (credential: {secret: string}) => fetch(f.base + usage, {headers: {authorization: 'Bearer ' + credential.secret}});
  await rejected(await api(readOnly), 403, 'FORBIDDEN');
  assert.deepEqual(await response<Usage>(await api(system), 200), read);
});

test('configuration inventory pages field and scheme usage while allowing only safe field cleanup', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const field = async (name: string) => response<CustomFieldDefinition>(
    await f.request(f.admin, '/custom-fields', 'POST', {name, kind: 'text'}), 201);
  const inUse = await field('Контакт для согласования поставки');
  const unused = await field('Контакт для согласования перевозки');
  const ordinary = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Доставить комплект документов', extensions: {customFields: {[inUse.id]: 'Начальник смены'}},
  }), 201);
  const created = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_schemes(name) VALUES('Весенняя складская смена') RETURNING id");
  const scheme = created.rows[0]!;
  await rejected(await f.request(f.member, configuration), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, configuration + '?limit=0'), 400, 'INVALID_INPUT');
  const first = await response<Page<Configuration>>(await f.request(f.admin, configuration + '?limit=2'), 200);
  assert.ok(first.nextCursor);
  const items = [...first.items];
  let cursor: string | null = first.nextCursor;
  while (cursor) {
    const next: Page<Configuration> = await response(
      await f.request(f.admin, configuration + '?' + new URLSearchParams({limit: '3', cursor})), 200);
    items.push(...next.items);
    cursor = next.nextCursor;
  }
  assert.equal(new Set(items.map(({id, kind}) => kind + id)).size, items.length);
  assert.deepEqual(items.find(item => item.id === scheme.id), {
    id: scheme.id, name: 'Весенняя складская смена', kind: 'permission-scheme', used: false, cleanupEligible: false,
  });
  const used = items.find(item => item.id === inUse.id);
  assert.equal(used?.used, true);
  assert.equal(used.issueCount, 1);
  assert.ok(used.lastValueUpdate && Number.isFinite(Date.parse(used.lastValueUpdate)));
  assert.equal(items.find(item => item.id === unused.id)?.lastValueUpdate, null);
  assert.equal(items.find(item => item.id === unused.id)?.cleanupEligible, true);
  assert.equal(items.find(item => item.id === inUse.id)?.cleanupEligible, false);
  const candidates = await response<Page<Configuration>>(await f.request(f.admin, configuration + '?cleanup=true&limit=1'), 200);
  assert.deepEqual(candidates.items.map(item => item.id), [unused.id]);
  assert.equal(candidates.nextCursor, null);
  await rejected(await f.request(f.admin, configuration + '?cleanup=false'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, clean(unused.id), 'DELETE'), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, clean('definitely-not-an-id'), 'DELETE'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, clean(inUse.id), 'DELETE'), 409, 'CUSTOMFIELD_IN_USE');
  await response(await f.request(f.admin, clean(unused.id), 'DELETE'), 204);
  await rejected(await f.request(f.admin, clean(unused.id), 'DELETE'), 404, 'NOT_FOUND');
  await response(await f.request(f.admin, '/issues/' + ordinary.key), 200);
  const {rows: audit} = await f.db.pool.query(
    "SELECT object_id FROM audit_entries WHERE action='admin-settings.manage' AND method='DELETE'");
  assert.deepEqual(audit, [{object_id: unused.id}]);
  const {rows: events} = await f.db.pool.query(
    "SELECT payload FROM outbox_events WHERE type='customfields.definition.changed' AND payload->>'fieldId'=$1", [unused.id]);
  assert.equal(events[0]?.payload.operation, 'deleted');
});

test('optimizer does not disclose protected issue usage and never deletes a concurrent new value', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const privateProject = await f.project('PRIVATE', f.outsider);
  const field = async (name: string) => response<CustomFieldDefinition>(
    await f.request(f.admin, '/custom-fields', 'POST', {name, kind: 'text'}), 201);
  const privateField = await field('Закрытая ведомость');
  const emptyField = await field('Запасная ведомость');
  const projectOnly = await response<CustomFieldDefinition>(
    await f.request(f.outsider, '/projects/' + privateProject.id + '/custom-fields', 'POST', {
      name: 'Номер защищённой сделки', kind: 'text',
    }), 201);
  await response(await f.request(f.outsider, '/projects/' + privateProject.id + '/issues', 'POST', {
    title: 'Договор поставки', extensions: {customFields: {[privateField.id]: 'Закрытая ведомость №12'}},
  }), 201);
  const list = await response<Page<Configuration>>(await f.request(f.admin, configuration), 200);
  for (const id of [privateField.id, emptyField.id]) {
    const item = list.items.find(entry => entry.id === id);
    assert.ok(item);
    assert.deepEqual([item.used, item.cleanupEligible, item.issueCount, item.lastValueUpdate], [false, false, 0, null]);
    await rejected(await f.request(f.admin, clean(id), 'DELETE'), 409, 'CUSTOMFIELD_CLEANUP_RESTRICTED');
  }
  assert.equal(list.items.some(item => item.id === projectOnly.id), false);
  for (const id of [projectOnly.id, randomUUID()])
    await rejected(await f.request(f.admin, clean(id), 'DELETE'), 404, 'NOT_FOUND');

  const scoped = await response<CustomFieldDefinition>(await f.request(f.admin,
    '/projects/' + f.main.id + '/custom-fields', 'POST', {name: 'Протокол проверки', kind: 'text'}), 201);
  const [save, remove] = await Promise.all([
    f.request(f.member, f.list, 'POST', {
      title: 'Проверить маршрут', extensions: {customFields: {[scoped.id]: 'Проверено по накладной'}},
    }),
    f.request(f.admin, clean(scoped.id), 'DELETE'),
  ]);
  assert.ok(save.status === 201 && remove.status === 409 || save.status === 400 && remove.status === 204,
    'exactly one of writing the first value and deleting the unused field wins');
  if (save.status === 201) {
    await rejected(remove, 409, 'CUSTOMFIELD_IN_USE');
    const issue = await response<Issue>(save, 201);
    const card = await response<Issue>(await f.request(f.admin, '/issues/' + issue.key), 200);
    assert.deepEqual(card.extensions?.customFields, {[scoped.id]: 'Проверено по накладной'});
  }
});

test('optimizer protects explicit saved-filter and dashboard field references, including concurrent saves', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const custom = async (name: string) => response<CustomFieldDefinition>(
    await f.request(f.admin, '/custom-fields', 'POST', {name, kind:'text'}), 201);
  const reference = (id: string) => 'cf[' + id + ']';
  const first = await custom('Код передачи смены');
  const second = await custom('Категория получателя груза');
  const filter = await response<{id: string}>(await f.request(f.member, '/query/filters', 'POST', {
    name: 'Личный контроль передачи смены', q: reference(first.id) + ' IS EMPTY',
  }), 201);
  const dashboard = await response<{id: string}>(await f.request(f.member, '/dashboards', 'POST', {
    name: 'Личный план контроля поставок',
    widgets: [{id: randomUUID(), column:0, kind:'distribution', field: reference(second.id), chart:'bar', source:{kind:'tql',q:''}}],
  }), 201);
  const available = await response<Page<Configuration>>(await f.request(f.admin, configuration + '?cleanup=true'), 200);
  assert.deepEqual(available.items, []);
  for (const id of [first.id, second.id])
    await rejected(await f.request(f.admin, clean(id), 'DELETE'), 409, 'CUSTOMFIELD_IN_USE');
  await response(await f.request(f.member, '/query/filters/' + filter.id, 'DELETE'), 204);
  await response(await f.request(f.member, '/dashboards/' + dashboard.id, 'DELETE'), 204);
  for (const id of [first.id, second.id])
    await response(await f.request(f.admin, clean(id), 'DELETE'), 204);

  const racing = await custom('Номер нового маршрута');
  const [save, remove] = await Promise.all([
    f.request(f.member, '/query/filters', 'POST', {
      name: 'Новые маршруты', q: reference(racing.id) + ' IS NOT EMPTY',
    }),
    f.request(f.admin, clean(racing.id), 'DELETE'),
  ]);
  if (save.status === 201) await rejected(remove, 409, 'CUSTOMFIELD_IN_USE');
  else {
    assert.equal(remove.status, 204);
    assert.ok(save.status === 400 || save.status === 404);
  }
});
