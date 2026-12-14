import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import type {IssueOptions, Screen, WebhookPayload} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('screen configuration events deliver committed identifiers to authorized webhooks', async t => {
  const f = await issueFixture(t);
  const owner = await f.user('Системный администратор');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [owner.id]);
  const previous = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (previous === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = previous;
  });
  const deliveries: {path: string; body: WebhookPayload}[] = [];
  const receiver = createServer((req, res) => {
    let input = '';
    req.setEncoding('utf8').on('data', chunk => { input += chunk; });
    req.on('end', () => {
      assert.match(String(req.headers['x-taskcup-signature']), /^t=\d+,v1=[a-f0-9]{64}$/);
      deliveries.push({path: req.url!, body: JSON.parse(input) as WebhookPayload});
      res.writeHead(204).end();
    });
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    receiver.closeAllConnections();
    return new Promise<void>(resolve => receiver.close(() => resolve()));
  });
  const address = receiver.address();
  assert.ok(address && typeof address === 'object');
  const sink = 'http://127.0.0.1:' + address.port;
  const project = '/projects/' + f.main.id;
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const type = types.find(candidate => candidate.isDefault)!;
  const events = ['screens.catalogue.changed', 'screens.project.changed'];
  await response(await f.request(owner, '/admin/webhooks', 'POST', {
    name: 'Отслеживание экранов', url: sink + '/global', events,
  }), 201);
  await response(await f.request(f.admin, project + '/webhooks', 'POST', {
    name: 'Настройки проекта', url: sink + '/project', events: [events[1]],
  }), 201);
  const screen = await response<Screen>(await f.request(owner, '/admin/screens/screens', 'POST', {
    name: 'Договоры с поставщиками', description: 'Внутреннее обсуждение',
    tabs: [{id: randomUUID(), name: 'Закупки', fields: ['title', 'dueDate']}],
  }), 201);
  await response(await f.request(f.admin, project + '/screens/layout/' + type.id, 'PUT', {
    version: 0, fields: [{field: 'dueDate', section: 'empty'}],
  }), 200);
  const until = Date.now() + 5000;
  while (deliveries.length < 2 && Date.now() < until) await delay(25);
  assert.deepEqual(deliveries.filter(item => item.body.event === events[0]).map(({path, body}) => [path, body.objects]), [
    ['/global', [{kind: 'screen-configuration', id: screen.id, configuration: 'screens', operation: 'created'}]],
  ]);
  assert.deepEqual(deliveries.filter(item => item.body.event === events[1]).map(({path, body}) => [path, body.objects]), [
    ['/project', [{kind: 'screen-project-configuration', id: f.main.id, projectId: f.main.id, typeId: type.id, operation: 'layout'}]],
  ]);
  await rejected(await f.request(f.admin, project + '/webhooks', 'POST', {
    name: 'Глобальные настройки', url: sink + '/invalid', events: [events[0]],
  }), 400, 'WEBHOOK_EVENT_SCOPE');
  const {rows} = await f.db.pool.query<{action: string; object_id: string; project_id: string}>(
    "SELECT action,object_id,project_id FROM audit_entries WHERE action IN ('screens.manage','screens.configure')",
  );
  assert.ok(rows.some(row => row.action === 'screens.manage' && row.object_id === screen.id));
  assert.ok(rows.some(row => row.action === 'screens.configure' && row.project_id === f.main.id));
});
