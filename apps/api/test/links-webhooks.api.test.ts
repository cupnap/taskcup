import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {Issue, WebhookPayload} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

test('signed link webhooks emit revision and operation without URLs and respect current issue access', async t => {
  const f = await issueFixture(t);
  const before = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (before === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = before;
  });
  const deliveries: WebhookPayload[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8').on('data', part => { body += part; });
    req.on('end', () => {
      assert.match(String(req.headers['x-taskcup-signature']), /^t=\d+,v1=[a-f0-9]{64}$/);
      deliveries.push(JSON.parse(body) as WebhookPayload);
      res.writeHead(204).end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const project = '/projects/' + f.main.id;
  const {item} = await response<{item: {id: string}}>(await f.request(f.admin, project + '/webhooks', 'POST', {
    name: 'Внешние ссылки диспетчерской', url: 'http://127.0.0.1:' + address.port, events: ['links.changed'],
  }), 201);
  const privateTitle = 'Инструкция дежурного логиста';
  const page = {kind: 'page', display: 'url', title: privateTitle, url: 'https://wiki.example.test/night-shift'};
  const projectPage = await response<{id: string}>(await f.request(f.admin, project + '/pages', 'POST', page), 201);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Регламент ночных рейсов'}), 201);
  const issuePath = '/issues/' + issue.key;
  const issueLink = await response<{id: string}>(await f.request(f.admin, issuePath + '/external-links', 'POST', page), 201);
  const deadline = Date.now() + 5000;
  while (deliveries.length < 2 && Date.now() < deadline) await delay(25);
  assert.equal(deliveries.length, 2);
  assert.deepEqual(deliveries[0]?.objects, [{kind: 'external-page', id: projectPage.id, projectId: f.main.id, operation: 'created', version: 1}]);
  assert.equal(deliveries[1]?.objects[0]?.kind, 'issue');
  if (deliveries[1]?.objects[0]?.kind === 'issue') {
    assert.deepEqual(deliveries[1].objects[0].externalLinks, [{id: issueLink.id, operation: 'created', version: 1}]);
  }
  assert.ok(deliveries.every(event => event.event === 'links.changed'));
  assert.doesNotMatch(JSON.stringify(deliveries), /wiki\.example|дежурного логиста/);
  const secretLevel = await response<{id: string}>(await f.request(f.admin, project + '/permission-levels', 'POST', {
    name: 'Редакторы регламента', principals: ['role:admin', 'user:' + f.member.id],
  }), 201);
  await response(await f.request(f.admin, issuePath + '/security', 'PUT', {levelId: secretLevel.id}), 204);
  await response(await f.request(f.admin, project + '/permission-levels/' + secretLevel.id, 'PATCH', {
    principals: ['user:' + f.member.id],
  }), 200);
  await response(await f.request(f.member, issuePath + '/external-links/' + issueLink.id + '?version=1', 'DELETE'), 204);
  const skippedBy = Date.now() + 5000;
  let skipped: number | null = 0;
  while (!skipped && Date.now() < skippedBy) {
    skipped = (await f.db.pool.query("SELECT 1 FROM webhook_deliveries WHERE subscription_id=$1 AND status='skipped'", [item.id])).rowCount;
    if (!skipped) await delay(25);
  }
  assert.equal(skipped, 1);
  assert.equal(deliveries.length, 2);
});
