import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue, WebhookPayload, Worklog} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('worklog webhooks publish the public lifecycle and omit restricted details even after a retry', async t => {
  const f = await issueFixture(t);
  const previous = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (previous === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = previous;
  });
  const delivered: WebhookPayload[] = [];
  const receiver = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8').on('data', (chunk: string) => { body += chunk; });
    req.on('end', () => {
      assert.match(String(req.headers['x-taskcup-signature']), /^t=\d+,v1=[a-f0-9]{64}$/);
      delivered.push(JSON.parse(body) as WebhookPayload);
      res.writeHead(204).end();
    });
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => { receiver.closeAllConnections(); return new Promise<void>(resolve => receiver.close(() => resolve())); });
  const address = receiver.address();
  assert.ok(address && typeof address === 'object');
  const project = '/projects/' + f.main.id;
  const {item: subscription} = await response<{item: {id: string}}>(await f.request(f.admin, project + '/webhooks', 'POST', {
    name: 'Журнал времени склада',
    url: 'http://127.0.0.1:' + address.port,
    events: ['worklog.created', 'worklog.updated', 'worklog.deleted'],
  }), 201);
  const description = {type:'doc',version:1,content:[{type:'paragraph',content:[
    {type:'text',text:'Принять груз',marks:[{type:'strong'}]},
  ]}]};
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Согласовать смены склада', description, extensions: {originalEstimate: '8h'},
  }), 201);
  const path = '/issues/' + issue.key + '/worklogs';
  const startedAt = '2026-11-25T08:20:00.000Z';
  const draft = {seconds: 5400, startedAt, comment: 'Закрытые реквизиты отгрузки'};
  const open = await response<Worklog>(await f.request(f.member, path, 'POST', draft), 201);
  await response(await f.request(f.member, path, 'POST', {
    ...draft, visibility: {kind: 'role', id: 'member'},
  }), 201);
  const waitFor = async (count: number) => {
    const deadline = Date.now() + 8000;
    while (delivered.length < count && Date.now() < deadline) await delay(25);
    assert.equal(delivered.length, count);
  };
  await waitFor(1);
  const [object] = delivered[0]!.objects;
  assert.ok(object?.kind === 'issue');
  assert.equal(object.fields?.description,'**Принять груз**');
  assert.deepEqual(object.fields?.descriptionDocument,description);
  const worklog = {id: open.id, seconds: 5400, startedAt};
  assert.deepEqual(delivered[0]?.objects.map(object => object.kind === 'issue' && 'worklog' in object ? object.worklog : null), [worklog]);
  assert.ok(!JSON.stringify(delivered[0]).includes(draft.comment));
  await response(await f.request(f.member, path + '/' + open.id, 'PATCH', {seconds: 7200}), 200);
  await waitFor(2);
  assert.equal(delivered[1]?.event, 'worklog.updated');
  const journal = project + '/webhooks/' + subscription.id + '/deliveries';
  const before = await response<{items: {id: string; eventType: string}[]}>(await f.request(f.admin, journal), 200);
  const publicDelivery = before.items.find(row => row.eventType === 'worklog.created');
  assert.ok(publicDelivery);
  await response(await f.request(f.member, path + '/' + open.id, 'PATCH', {visibility: {kind: 'role', id: 'member'}}), 200);
  await waitFor(3);
  assert.equal(delivered[2]?.event, 'worklog.deleted');
  assert.deepEqual(delivered[2]?.objects.map(object => object.kind === 'issue' && 'worklog' in object ? object.worklog : null), [{id: open.id}]);
  const deliveries = await response<{items: {eventType: string}[]}>(await f.request(f.admin, journal), 200);
  assert.deepEqual(deliveries.items.map(row => row.eventType), ['worklog.deleted']);
  await rejected(await f.request(f.admin, journal + '/' + publicDelivery.id), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, journal + '/' + publicDelivery.id + '/retry', 'POST', {}), 404, 'NOT_FOUND');
});
