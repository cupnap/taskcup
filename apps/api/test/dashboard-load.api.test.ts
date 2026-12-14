import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type {Dashboard, DashboardData} from '@taskcup/shared';
import { registerQueryField } from '../src/modules/query/fields';
import { issueFixture, response } from './issues-fixture';

const source = { kind: 'tql', q: 'project = SHIP AND dispatchDelay = 1 ORDER BY created DESC' };
const widgets = [
  { id: randomUUID(), kind: 'results', column: 0, source, fields: ['key', 'title', 'assignee'] },
  { id: randomUUID(), kind: 'distribution', column: 1, source, field: 'status', chart: 'bar' },
  { id: randomUUID(), kind: 'createdResolved', column: 0, source, days: 30, interval: 'day' },
  { id: randomUUID(), kind: 'matrix', column: 1, source, first: 'priority', second: 'labels' },
  { id: randomUUID(), kind: 'assigned', column: 0, source },
  { id: randomUUID(), kind: 'activity', column: 1, source },
] as const;

test('a shared six-widget dashboard opened by twelve viewers at once and refreshed per widget waits in the TQL queue instead of returning 429', async t => {
  const f = await issueFixture(t);
  t.after(registerQueryField('dispatchDelay', { kind: 'number', expression: '(SELECT 1 FROM pg_sleep(0.02))' }));
  for (let n = 1; n <= 5; n++)
    await response(await f.request(f.admin, f.list, 'POST', {
      title: 'Отгрузка партии №' + n, labels: [n % 2 ? 'склад «Юг»' : 'склад «Север»'], assigneeId: n % 3 ? f.member.id : null,
    }), 201);
  const viewers = await Promise.all(Array.from({ length: 12 }, (_, n) => f.user('Диспетчер смены ' + (n + 1))));
  for (const viewer of viewers)
    await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')", [f.main.id, viewer.id]);
  const dashboard = await response<Dashboard>(await f.request(f.admin, '/dashboards', 'POST',
    { name: 'Диспетчерская · все склады', columns: 2, widgets }), 201);
  const url = '/dashboards/' + dashboard.id;
  await response(await f.request(f.admin, url, 'PATCH', { version: dashboard.version, share: { kind: 'project', id: f.main.id } }), 200);
  const opened = await Promise.all(viewers.map((viewer) => f.request(viewer, url + '/data')));
  for (const res of opened) {
    const data = await response<DashboardData>(res, 200);
    assert.deepEqual(data.widgets.map(({error}) => error), widgets.map(() => undefined));
  }
  const refreshed = await Promise.all(viewers.flatMap((viewer) =>
    widgets.map(({ id }) => f.request(viewer, url + '/widgets/' + id))));
  assert.deepEqual(refreshed.map(({ status }) => status), refreshed.map(() => 200));
});
