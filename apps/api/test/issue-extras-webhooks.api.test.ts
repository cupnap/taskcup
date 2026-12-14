import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {Issue, WebhookPayload} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

test('webhook recipients see issue field history and safe property and link metadata', async (t) => {
  const {main, request, admin, member, list} = await issueFixture(t);
  const recorded: WebhookPayload[] = [];
  const receiver = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (chunk: Buffer) => parts.push(chunk));
    req.on('end', () => {
      recorded.push(JSON.parse(Buffer.concat(parts).toString()) as WebhookPayload);
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const previous = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (previous === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = previous;
    receiver.closeAllConnections();
    return new Promise<void>((resolve) => receiver.close(() => resolve()));
  });
  const address = receiver.address();
  assert.ok(address && typeof address === 'object');
  const project = '/projects/' + main.id;
  const events = [
    'issue.updated', 'issue-extras.property.changed', 'issue-extras.remote-link.changed', 'issue-extras.project-property.changed',
  ];
  await response(await request(admin, project + '/webhooks', 'POST', {
    name: 'Сверка событий склада', url: 'http://127.0.0.1:' + address.port, events,
  }), 201);
  const issue = await response<Issue>(await request(member, list, 'POST', {title: 'Сверить свежую накладную'}), 201);
  const path = '/issues/' + issue.key;
  await response(await request(member, path, 'PATCH', {extensions: {startDate: '2027-02-19'}}), 200);
  const until = Date.now() + 5000;
  while (!recorded.length && Date.now() < until) await delay(25);
  const issueUpdated = recorded[0]?.objects[0];
  assert.equal(issueUpdated?.kind, 'issue');
  assert.equal(issueUpdated.fields?.startDate, '2027-02-19');
  assert.deepEqual(issueUpdated.changes, [{field: 'startDate', before: null, after: '2027-02-19'}]);
  await response(await request(member, path + '/properties/vendor', 'PUT', {password: 'do-not-deliver-secret'}), 201);
  await response(await request(admin, project + '/properties/vendor', 'PUT', {password: 'do-not-deliver-secret'}), 201);
  const link = await response<{id: string}>(await request(member, path + '/remote-links', 'POST', {
    globalId: 'do-not-deliver-global-id',
    object: {url: 'https://warehouse.example.test/?key=do-not-deliver-secret', title: 'Акт'},
  }), 201);
  const deadline = Date.now() + 5000;
  while (recorded.length < events.length && Date.now() < deadline) await delay(25);
  assert.deepEqual(recorded.map(({event}) => event).sort(), [...events].sort());
  assert.doesNotMatch(JSON.stringify(recorded), /do-not-deliver|password|vendor/);
  const remoteLinked = recorded.find(({event}) => event === 'issue-extras.remote-link.changed')?.objects[0];
  assert.equal(remoteLinked?.kind, 'issue');
  assert.deepEqual(remoteLinked.remoteLinks, [{id: link.id, operation: 'created'}]);
});
