import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {IssueConfigProject, WebhookPayload} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

test('signed webhook catalogue and scheme events use their administrative scope and committed IDs', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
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
  t.after(() => { receiver.closeAllConnections(); return new Promise<void>(resolve => receiver.close(() => resolve())); });
  const address = receiver.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port;
  const project = '/projects/' + f.main.id;
  const events = ['issue-config.catalogue.changed', 'issue-config.project.changed'];
  // The scheme catalogue is a site event: only the system webhook subscribes to it.
  for (const [path, endpoint, subscribed] of [['/admin/webhooks', '/global', events], [project + '/webhooks', '/project', events.slice(1)]] as const)
    await response(await f.request(f.admin, path, 'POST', {name: 'Настройки отгрузки', url: url + endpoint, events: subscribed}), 201);

  const before = await response<IssueConfigProject>(await f.request(f.admin, project + '/issue-config'), 200);
  const {id} = await response<{id: string}>(await f.request(f.admin, '/admin/issue-config/type-schemes', 'POST', {
    name: 'Задачи ночной смены', memberIds: [before.typeSchemes[0]!.defaultId], defaultId: before.typeSchemes[0]!.defaultId,
  }), 201);
  const after = await response<IssueConfigProject>(await f.request(f.admin, project + '/issue-config', 'PUT', {
    version: before.version, typeSchemeId: id, prioritySchemeId: before.prioritySchemeId,
  }), 200);
  const until = Date.now() + 5000;
  while (deliveries.length < 3 && Date.now() < until) await delay(25);
  assert.deepEqual(deliveries.filter(item => item.body.event === events[0]).map(({path,body}) => [path,body.objects]), [
    ['/global', [{kind:'issue-configuration', id, configuration:'type-schemes', operation:'created'}]],
  ]);
  assert.deepEqual(deliveries.filter(item => item.body.event === events[1]).map(({path,body}) => [path,body.objects]).sort(), [
    ['/global', [{kind:'issue-configuration-assignment', id: f.main.id, typeSchemeId:id, prioritySchemeId:after.prioritySchemeId}]],
    ['/project', [{kind:'issue-configuration-assignment', id: f.main.id, typeSchemeId:id, prioritySchemeId:after.prioritySchemeId}]],
  ]);
});
