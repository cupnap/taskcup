import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { CustomFieldDefinition, Dashboard, DashboardData, DashboardWidget, DashboardWidgetData, Issue } from '@taskcup/shared';
import { WebhookProjection } from '../src/modules/webhooks';
import { issueFixture, rejected, response } from './issues-fixture';

const path = '/dashboards';
const widget = { id: randomUUID(), column: 0, kind: 'assigned', source: { kind: 'tql', q: 'project = SHIP' } };

test('saves a legacy-readable layout and retains extended widgets through legacy layout edits', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, '/custom-fields', 'POST', {
    name: 'Дата разгрузки', kind: 'date',
  }), 201);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Проверить окна разгрузки', extensions: {customFields: {[field.id]: '2026-01-05'}},
  }), 201);
  const legacy: DashboardWidget = {id: randomUUID(), kind: 'results', column: 0,
    fields: ['key'], source: {kind: 'tql', q: 'project = SHIP'}};
  const calendar: DashboardWidget = {id: randomUUID(), kind: 'calendar', column: 1,
    dateField: `cf[${field.id}]`, includeVersions: false, source: legacy.source};
  const layout = [legacy, calendar];
  const dashboard = await response<Dashboard>(await f.request(f.admin, path, 'POST', {
    name: 'План приёмки склада', columns: 2, widgets: layout, share: {kind: 'project', id: f.main.id},
  }), 201);
  const url = path + '/' + dashboard.id;
  assert.deepEqual(dashboard.widgets, layout);
  const system = await response<Dashboard>(await f.request(f.admin, path + '/system'), 200);
  assert.equal(system.widgets[0]?.kind, 'introduction');
  async function storedLayout(id: string) {
    const {rows: [row]} = await f.db.pool.query<{widgets: DashboardWidget[]}>('SELECT widgets FROM dashboards WHERE id=$1', [id]);
    return row!.widgets;
  }
  function emptyTable(original: DashboardWidget): DashboardWidget {
    return {id: original.id, column: original.column, kind: 'results', fields: ['key'], source: {kind: 'tql', q: 'key IS EMPTY'}};
  }
  const [stored, systemStored] = await Promise.all([storedLayout(dashboard.id), storedLayout(system.id)]);
  assert.deepEqual([stored, systemStored], [[legacy, emptyTable(calendar)], [emptyTable(system.widgets[0]!)]]);
  const data = await response<DashboardWidgetData>(await f.request(f.member, url + '/widgets/' + calendar.id + '?month=2026-01'), 200);
  assert.deepEqual(data.rows.map(row => row.key), [issue.key]);
  await rejected(await f.request(f.admin, '/custom-fields/' + field.id + '?confirm=true', 'DELETE'), 409, 'CUSTOMFIELD_IN_USE');
  await response(await f.request(f.outsider, url + '/data'), 404);

  // The old application can save this layout and move a placeholder by its widget ID.
  const moved = {...calendar, column: 0};
  await f.db.pool.query('UPDATE dashboards SET widgets=$1,version=version+1 WHERE id=$2', [
    JSON.stringify([emptyTable(moved), legacy]), dashboard.id,
  ]);
  const detail = async () => response<Dashboard>(await f.request(f.admin, url), 200);
  assert.deepEqual((await detail()).widgets, [moved, legacy]);
  const changed = await response<Dashboard>(await f.request(f.admin, url, 'PATCH', {
    version: dashboard.version + 1, widgets: [emptyTable(moved), legacy],
  }), 200);
  assert.deepEqual(changed.widgets, [emptyTable(moved), legacy]);
  assert.deepEqual((await detail()).widgets, changed.widgets);
});

test('copy and favorites follow current visibility and preserve the independent layouts', async t => {
  const f = await issueFixture(t);
  const original = await response<Dashboard>(await f.request(f.admin, path, 'POST', {
    name: 'Суточная диспетчерская сводка', share: { kind: 'project', id: f.main.id }, widgets: [widget],
  }), 201);
  const url = path + '/' + original.id;
  const copyBody = { name: 'Сводка ночной смены' };
  await response(await f.request(f.outsider, url + '/copy', 'POST', copyBody), 404);
  await response(await f.request(f.member, url + '/copy', 'POST', { name: '' }), 400);
  await response(await f.request(f.outsider, url + '/favorite', 'PUT', { favorite: true }), 404);
  const copy = await response<Dashboard>(await f.request(f.member, url + '/copy', 'POST', copyBody), 201);
  assert.equal(copy.ownerId, f.member.id);
  assert.deepEqual(copy.share, { kind: 'private' });
  assert.notEqual(copy.widgets[0]?.id, widget.id);
  assert.deepEqual({ ...copy.widgets[0], id: widget.id }, widget);
  await response(await f.request(f.viewer, path + '/' + copy.id), 404);
  await response(await f.request(f.member, url + '/favorite', 'PUT', { favorite: true }), 200);
  await response(await f.request(f.member, url + '/favorite', 'PUT', { favorite: true }), 200);
  const favorites = async () => (await response<{ items: Dashboard[] }>(await f.request(f.member, path + '/favorites'), 200)).items;
  assert.deepEqual((await favorites()).map(item => item.id), [original.id]);
  await response(await f.request(f.admin, url, 'PATCH', { version: original.version, share: { kind: 'private' } }), 200);
  assert.deepEqual(await favorites(), []);
  await response(await f.request(f.member, url + '/favorite', 'PUT', { favorite: false }), 404);
  await response(await f.request(f.member, path + '/' + copy.id + '/data'), 200);
});

test('revocation and favorite writes racing one another converge on the currently readable list', async t => {
  const f = await issueFixture(t);
  const original = await response<Dashboard>(await f.request(f.admin, path, 'POST', {
    name: 'Временная сводка для дежурных', share: {kind: 'project', id: f.main.id},
  }), 201);
  const url = path + '/' + original.id;
  const [favorite, update] = await Promise.all([
    f.request(f.member, url + '/favorite', 'PUT', {favorite: true}),
    f.request(f.admin, url, 'PATCH', {version: original.version, share: {kind: 'private'}}),
  ]);
  assert.ok([200, 404].includes(favorite.status), await favorite.text());
  await response(update, 200);
  const current = await response<{items: Dashboard[]}>(await f.request(f.member, path + '/favorites'), 200);
  assert.deepEqual(current.items, []);
});

test('system dashboard is editable only by administrators and retains existing personal defaults', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const original = await response<Dashboard>(await f.request(f.member, path, 'POST', {
    name: 'Личная сводка с существующим гаджетом', widgets: [widget],
  }), 201);
  await response(await f.request(f.member, path + '/default', 'PUT', { id: original.id }), 200);
  const system = await response<Dashboard>(await f.request(f.member, path + '/system'), 200);
  assert.equal(system.system, true);
  const patch = { columns: 2, widgets: [widget], version: system.version };
  await response(await f.request(f.member, path + '/system', 'PATCH', patch), 403);
  await response(await f.request(f.admin, path + '/system', 'PATCH', { ...patch, columns: 4 }), 400);
  const updates = await Promise.all([
    f.request(f.admin, path + '/system', 'PATCH', patch),
    f.request(f.admin, path + '/system', 'PATCH', {...patch, name: 'Параллельная правка'}),
  ]);
  assert.deepEqual(updates.map(result => result.status).sort(), [200, 409]);
  await response(await f.request(f.admin, path + '/' + system.id, 'DELETE'), 403);
  await response(await f.request(f.outsider, path + '/' + system.id + '/data'), 200);
  assert.deepEqual(await response(await f.request(f.member, path + '/default'), 200), { id: original.id });
  assert.deepEqual((await response<Dashboard>(await f.request(f.member, path + '/' + original.id), 200)).widgets, [widget]);
  const {rows: audit} = await f.db.pool.query(
    "SELECT object_id FROM audit_entries WHERE action='dashboard.system.manage' AND method='PATCH'",
  );
  assert.deepEqual(audit, [{object_id: system.id}]);
  const {rows: events} = await f.db.pool.query<{id: string; payload: unknown}>(
    "SELECT id,payload FROM outbox_events WHERE type='dashboard.system.changed'",
  );
  assert.deepEqual(events.map(event => event.payload), [{dashboardId: system.id, actorId: f.admin.id}]);
  const client = await f.db.pool.connect();
  try {
    const projection = f.app.get(WebhookProjection);
    const event = await projection.reference(client, events[0]!.id, null);
    assert.deepEqual(await projection.visibleObjects(client, {id: f.member.id, sessionId: '', sysadmin: false}, event), []);
    assert.deepEqual(await projection.visibleObjects(client, {id: f.admin.id, sessionId: '', sysadmin: true}, event),
      [{kind: 'system-dashboard', id: system.id}]);
  } finally {
    client.release();
  }
});

test('personal and statistics gadgets apply current issue, filter, project and worklog visibility', async t => {
  const f = await issueFixture(t);
  const source = widget.source;
  const other = await f.project('CONF');
  const visible = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Сверить время грузчиков на ночной смене', assigneeId: f.member.id, labels: ['склад', 'ночная смена'],
  }), 201);
  const hidden = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Закрытая накладная', assigneeId: f.member.id, labels: ['внутренний тариф'],
  }), 201);
  for (const table of ['issue_votes', 'issue_watchers']) {
    await f.db.pool.query(`INSERT INTO ${table}(issue_id,user_id) VALUES ($1,$3),($2,$3) ON CONFLICT DO NOTHING`, [visible.id, hidden.id, f.member.id]);
  }
  await f.db.pool.query(`
    WITH level AS (INSERT INTO permission_levels(project_id,name,principals)
      VALUES ($1,'Только начальник склада',ARRAY['role:admin']) RETURNING id)
    UPDATE issues SET security_level_id=level.id FROM level WHERE issues.id=$2`, [f.main.id, hidden.id]);
  await f.db.pool.query(`
    UPDATE issues i SET status_id=s.id FROM issue_statuses s
    WHERE i.id=ANY($1::uuid[]) AND s.project_id=i.project_id AND s.category='in_progress'`, [[visible.id, hidden.id]]);
  await f.db.pool.query(`
    INSERT INTO worklog_entries(issue_id,author_id,project_id,seconds,started_at,restriction)
    VALUES ($1,$3,$4,3600,now(),NULL),($1,$3,$4,7200,now(),'role:admin'),($2,$3,$4,900,now(),NULL)`,
  [visible.id, hidden.id, f.admin.id, f.main.id]);
  await f.db.pool.query(`
    INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,worklog_restriction)
    VALUES ($1,$2,'remainingEstimate','7200','0','role:admin')`, [visible.id, f.admin.id]);
  const filter = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Рейсы основной смены', q: source.q, share: { kind: 'all' },
  }), 201);
  const filterUrl = '/query/filters/' + filter.id;
  await response(await f.request(f.member, filterUrl, 'PATCH', { favorite: true }), 200);
  const definitions = [
    { kind: 'inProgress', source }, { kind: 'voted', source }, { kind: 'watched', source },
    { kind: 'labels', source }, { kind: 'heatMap', field: 'labels', source },
    { kind: 'workloadPie', field: 'assignee', measure: 'spent', source },
    { kind: 'favoriteFilters', showIssueCount: true }, { kind: 'projects' }, { kind: 'activity', source },
  ].map(value => ({...value, id: randomUUID(), column: 0}));
  const {id} = await response<Dashboard>(await f.request(f.admin, path, 'POST', {
    name: 'Сводка грузовой смены', widgets: definitions, share: { kind: 'all' },
  }), 201);
  const data = async () => (await response<DashboardData>(await f.request(f.member, path + '/' + id + '/data'), 200)).widgets;
  const results = await data();
  for (const item of results.slice(0, 3)) {
    assert.deepEqual(item.rows.map(row => row.key), [visible.key]);
    assert.equal(item.total, 1);
    assert.ok(item.searchQuery);
    const page = await response<{items: {key: string}[]}>(await f.request(f.member,
      '/query/search?' + new URLSearchParams({q: item.searchQuery})), 200);
    assert.deepEqual(page.items.map(row => row.key), [visible.key]);
  }
  for (const item of results.slice(3, 5)) {
    assert.deepEqual(item.rows.map(row => row.label).sort(), ['ночная смена', 'склад']);
  }
  assert.deepEqual(results[5]?.rows.map(row => row.count), [3600]);
  assert.deepEqual(results[6]?.rows, [{id: filter.id, name: 'Рейсы основной смены', count: null}]);
  const countPath = path + '/' + id + '/widgets/' + results[6]!.id + '/filters/' + filter.id + '/count';
  assert.deepEqual(await response(await f.request(f.member, countPath), 200), {count: 1, projectIds: [f.main.id]});
  assert.ok(results[7]?.rows.some(row => row.id === f.main.id));
  assert.ok(!results[7]?.rows.some(row => row.id === other.id));
  assert.ok(!results[8]?.rows.some(row => row.field === 'remainingEstimate'));
  await response(await f.request(f.admin, filterUrl, 'PATCH', {share: {kind: 'private'}}), 200);
  assert.deepEqual((await data())[6]?.rows, []);
  const revoked = await response(await f.request(f.member, countPath), 404);
  assert.deepEqual(revoked, await response(await f.request(f.member, countPath.replace(filter.id, randomUUID())), 404));
});

test('static gadgets round-trip safe configuration and reject invalid links, rich text and layout', async t => {
  const f = await issueFixture(t);
  const document = {type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'text', text: 'Получение накладных · смена 3'}]}]};
  const definitions = [
    {kind: 'introduction', text: 'Добро пожаловать, дежурная смена'},
    {kind: 'quickLinks', links: [{ label: 'Дежурные проекты', href: '/projects' }]},
    {kind: 'spacer', height: 72}, {kind: 'richText', document},
  ].map(value => ({...value, id: randomUUID(), column: 0}));
  for (const invalid of [
    {...definitions[1], links: [{label: 'поддельная ссылка', href: 'javascript:alert(1)'}]},
    {...definitions[1], links: [{label: 'поддельная ссылка', href: '//example.invalid'}]},
    {...definitions[2], height: 481},
    {...definitions[3], document: {...document, content: [{type: 'iframe'}]}},
  ]) await response(await f.request(f.admin, path, 'POST', {name: 'Плохие настройки', widgets: [invalid]}), 400);
  const dashboard = await response<Dashboard>(await f.request(f.admin, path, 'POST', {
    name: 'Памятка дежурного диспетчера', widgets: definitions,
  }), 201);
  assert.deepEqual(dashboard.widgets, definitions);
  const {widgets} = await response<DashboardData>(await f.request(f.admin, path + '/' + dashboard.id + '/data'), 200);
  assert.deepEqual(widgets.map(item => item.rows), [[{text: definitions[0]!.text}], definitions[1]!.links, [], []]);
});

test('OpenAPI documents dashboard mutations and their token scopes', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const system = await response<Dashboard>(await f.request(f.admin, path + '/system'), 200);
  async function token(scope: string) {
    return (await response<{secret: string}>(await f.request(f.admin, '/profile/tokens', 'POST', {
      name: 'Настройка сводки отдела', scopes: [scope],
    }), 201)).secret;
  }
  async function rename(secret: string) {
    return fetch(f.base + path + '/system', {
      method: 'PATCH', headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
      body: JSON.stringify({name: 'Общая сменная сводка', version: system.version}),
    });
  }
  await response(await rename(await token('read')), 403);
  const updated = await response<Dashboard>(await rename(await token('system:admin')), 200);
  assert.equal(updated.version, system.version + 1);
  type Operation = {'x-permission': string; 'x-token-scopes': string[]; requestBody?: unknown; responses: Record<string, unknown>};
  const {paths} = await response<{paths: Record<string, Record<string, Operation>>}>(await fetch(f.base + '/openapi.json'), 200);
  for (const [route, method, action, scope, status] of [
    ['/dashboards/{dashboardId}/favorite', 'put', 'dashboard.manage', 'write', '200'],
    ['/dashboards/{dashboardId}/copy', 'post', 'dashboard.manage', 'write', '201'],
    ['/dashboards/system', 'patch', 'dashboard.system.manage', 'system:admin', '200'],
  ] as const) {
    const operation = paths[route]?.[method];
    assert.equal(operation?.['x-permission'], action);
    assert.ok(operation['x-token-scopes'].includes(scope));
    assert.ok(operation.requestBody);
    assert.ok(operation.responses[status]);
  }
  assert.ok(paths['/dashboards/system']?.patch?.responses['409']);
});

test('anonymous system dashboard access follows the site policy and the saved share', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  const system = await response<Dashboard>(await f.request(f.admin, path + '/system'), 200);
  await response(await fetch(f.base + path + '/system'), 404);
  await response(await f.request(f.admin, path + '/system', 'PATCH', {
    version: system.version, share: {kind: 'public'},
  }), 200);
  const shared = await response<Dashboard>(await fetch(f.base + path + '/system'), 200);
  assert.equal(shared.id, system.id);
  assert.equal(shared.favorite, false);
  await response(await fetch(f.base + path + '/' + system.id + '/data'), 200);
});
