import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {WebhookPayload} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

test('signed component lifecycle webhooks use committed IDs and the current delivery actor grant', async t => {
  const f = await issueFixture(t);
  const previous = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (previous === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = previous;
  });
  const deliveries: WebhookPayload[] = [];
  const receiver = createServer((req, res) => {
    let input = '';
    req.setEncoding('utf8').on('data', chunk => { input += chunk; });
    req.on('end', () => {
      assert.match(String(req.headers['x-taskcup-signature']), /^t=\d+,v1=[a-f0-9]{64}$/);
      deliveries.push(JSON.parse(input) as WebhookPayload);
      res.writeHead(204).end();
    });
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => { receiver.closeAllConnections(); return new Promise<void>(resolve => receiver.close(() => resolve())); });
  const address = receiver.address();
  assert.ok(address && typeof address === 'object');
  const project = '/projects/' + f.main.id;
  const {item: subscription} = await response<{item: {id: string}}>(await f.request(f.admin, project + '/webhooks', 'POST', {
    name: 'Изменения отделов доставки', url: 'http://127.0.0.1:' + address.port, events: ['components.changed', 'issue.updated'],
  }), 201);
  const components = project + '/components';
  const source = await response<{id: string}>(await f.request(f.admin, components, 'POST', {name: 'Курьеры'}), 201);
  const destination = await response<{id: string}>(await f.request(f.admin, components, 'POST', {name: 'Доставка'}), 201);
  await response(await f.request(f.admin, components + '/' + source.id + '/merge', 'POST', {targetId: destination.id}), 202);

  const deadline = Date.now() + 5000;
  while (deliveries.length < 3 && Date.now() < deadline) await delay(25);
  assert.equal(deliveries.length, 3);
  assert.ok(deliveries.every(event => event.event === 'components.changed' && event.objects.length === 1));
  assert.deepEqual(new Set(deliveries.flatMap(event => event.objects)), new Set([
    {kind: 'component', id: source.id, projectId: f.main.id, operation: 'created'},
    {kind: 'component', id: destination.id, projectId: f.main.id, operation: 'created'},
    {kind: 'component', id: source.id, projectId: f.main.id, operation: 'merged', targetId: destination.id},
  ]));
  const journal = project + '/webhooks/' + subscription.id + '/deliveries';
  assert.equal((await response<{items: unknown[]}>(await f.request(f.admin, journal), 200)).items.length, 3);

  const issue = await response<{key: string}>(await f.request(f.member, f.list, 'POST', {title: 'Пересчитать маршрут курьеров'}), 201);
  await response(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {extensions: {components: [destination.id]}}), 200);
  const updatedBy = Date.now() + 5000;
  while (deliveries.length < 4 && Date.now() < updatedBy) await delay(25);
  const issueDelivery = deliveries[3]?.objects[0];
  assert.equal(issueDelivery?.kind, 'issue');
  assert.deepEqual(issueDelivery.fields?.componentIds, [destination.id]);
  assert.deepEqual(issueDelivery.changes, [{field: 'components', before: [], after: ['Доставка']}]);

  await f.db.pool.query("UPDATE permission_rules SET principals='{}' WHERE action='components.view'");
  await response(await f.request(f.admin, components + '/' + destination.id, 'PATCH', {archived: true}), 200);
  const skippedBy = Date.now() + 5000;
  let skipped = 0;
  while (!skipped && Date.now() < skippedBy) {
    const result = await f.db.pool.query("SELECT 1 FROM webhook_deliveries WHERE subscription_id=$1 AND status='skipped'", [subscription.id]);
    skipped = result.rowCount ?? 0;
    if (!skipped) await delay(25);
  }
  assert.equal(skipped, 1);
  assert.equal(deliveries.length, 4);
  const page = await response<{items: {id: string; eventType: string}[]}>(await f.request(f.admin, journal), 200);
  assert.deepEqual(page.items.map(item => item.eventType), ['issue.updated']);
  const stored = await response<{attempts: {requestBody: string}[]}>(await f.request(f.admin, journal + '/' + page.items[0]!.id), 200);
  const object = (JSON.parse(stored.attempts[0]!.requestBody) as WebhookPayload).objects[0];
  assert.equal(object?.kind, 'issue');
  assert.equal(object.fields?.componentIds, undefined);
  assert.equal(object.changes, undefined);
});
