import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Board, Issue, Page } from '@taskcup/shared';
import { webhookPath, webhookReceiver, withWebhookEnv } from './fixtures/webhooks';
import { issueFixture, rejected, response } from './issues-fixture';

type Filter = {id: string};
type Card = {id: string};

test('saved filter references expand for boards, quick filters, dashboards and webhooks as their reader', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const create = (title: string, labels: string[] = []) =>
    f.request(f.admin, f.list, 'POST', {title, labels}).then(res => response<Issue>(res, 201));
  const cargo = await create('Накладная на рефрижератор', ['груз']);
  await create('Журнал смены диспетчера');
  const cargoName = 'Грузовые рейсы диспетчерской';
  await response<Filter>(await f.request(f.admin, '/query/filters', 'POST', {name: cargoName, q: 'labels = груз'}), 201);
  const nested = await response<Filter>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Вложенная сводка склада', q: 'filter = ' + JSON.stringify(cargoName),
  }), 201);
  const memberOnly = await response<Filter>(await f.request(f.member, '/query/filters', 'POST', {
    name: 'Личные заметки кладовщика', q: 'project = SHIP',
  }), 201);

  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Доска по вложенному фильтру', kind: 'kanban', filterId: nested.id,
  }), 201);
  const cards = async (path: string) => (await response<Page<Card>>(await f.request(f.admin, path), 200)).items.map(({id}) => id);
  assert.deepEqual(await cards('/boards/' + board.id + '/cards'), [cargo.id]);

  const team = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Доска с быстрым фильтром', kind: 'kanban',
  }), 201);
  const current = await response<Board>(await f.request(f.admin, '/boards/' + team.id), 200);
  const configured = await response<Board>(await f.request(f.admin, '/boards/' + team.id, 'PATCH', {
    name: current.name, columns: current.columns, version: current.version, swimlanes: 'none',
    quickFilters: [{name: 'Только грузы', q: 'filter = ' + JSON.stringify(cargoName)}],
  }), 200);
  assert.deepEqual(await cards('/boards/' + team.id + '/cards?quickFilterId=' + configured.quickFilters[0]!.id), [cargo.id]);
  await rejected(await f.request(f.admin, '/boards/' + team.id, 'PATCH', {
    name: configured.name, columns: configured.columns, version: configured.version, swimlanes: 'none',
    quickFilters: [{name: 'Чужой фильтр', q: 'filter = ' + memberOnly.id}],
  }), 400, 'TQL_INVALID');

  const widget = {id: randomUUID(), kind: 'results', column: 0, source: {kind: 'tql', q: 'filter = ' + nested.id}, fields: ['key']};
  const dashboard = await response<{id: string}>(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Сводка по вложенным фильтрам', columns: 1, widgets: [widget],
  }), 201);
  const data = await response<{widgets: {rows: {key?: string}[]; error?: unknown}[]}>(
    await f.request(f.admin, '/dashboards/' + dashboard.id + '/data'), 200);
  assert.equal(data.widgets[0]?.error, undefined);
  assert.deepEqual(data.widgets[0]?.rows.map(row => row.key), [cargo.key]);

  const receiver = await webhookReceiver(t, ({reply}) => { reply.writeHead(204).end(); });
  const hook = {name: 'Грузы на центральный склад', url: receiver.url, events: ['issue.updated']};
  await response(await f.request(f.admin, webhookPath(f), 'POST', {...hook, tql: 'filter = ' + nested.id}), 201);
  await rejected(await f.request(f.admin, webhookPath(f), 'POST', {...hook, tql: 'filter = ' + memberOnly.id}), 400, 'TQL_INVALID');
});

test('a board owner who loses access to a referenced filter gets a query error instead of a server error', async t => {
  const f = await issueFixture(t);
  await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Пломба вагона', labels: ['груз']}), 201);
  const shared = await response<Filter>(await f.request(f.member, '/query/filters', 'POST', {
    name: 'Общий фильтр кладовщика', q: 'labels = груз', share: {kind: 'project', id: f.main.id},
  }), 201);
  const wrapper = await response<Filter>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Обёртка над общим фильтром', q: 'filter = ' + shared.id,
  }), 201);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Доска на чужом фильтре', kind: 'kanban', filterId: wrapper.id,
  }), 201);
  assert.equal((await response<Page<Card>>(await f.request(f.admin, '/boards/' + board.id + '/cards'), 200)).items.length, 1);
  await response(await f.request(f.member, '/query/filters/' + shared.id, 'PATCH', {share: {kind: 'private'}}), 200);
  const res = await f.request(f.admin, '/boards/' + board.id + '/cards');
  assert.ok(res.status >= 400 && res.status < 500, 'status ' + res.status);
  const body = await res.json() as {error?: {code: string; message: string}};
  assert.ok(body.error?.code);
  assert.ok(!JSON.stringify(body).includes('labels = груз'));
});
