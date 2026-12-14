import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {WebhookPayload, WorkflowState} from '@taskcup/shared';
import {WebhookEvents} from '../src/modules/webhooks/events';
import {webhookReceiver,withWebhookEnv} from './fixtures/webhooks';
import {issueFixture, response} from './issues-fixture';

test('shared scheme webhooks reach the site and affected project without disclosing other projects or ACLs', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const inactive = await f.project('OTHR');
  const previous = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (previous === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = previous;
  });
  const delivered: {path: string; body: WebhookPayload}[] = [];
  const receiver = createServer((req, res) => {
    let input = '';
    req.setEncoding('utf8').on('data', chunk => {input += chunk;});
    req.on('end', () => {
      assert.match(String(req.headers['x-taskcup-signature']), /^t=\d+,v1=[a-f0-9]{64}$/);
      delivered.push({path: req.url!, body: JSON.parse(input) as WebhookPayload});
      res.writeHead(204).end();
    });
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => {receiver.closeAllConnections(); return new Promise<void>(resolve => receiver.close(() => resolve()));});
  const address = receiver.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port;
  const main = '/projects/' + f.main.id;
  const events = ['workflow.shared.changed', 'workflow.published', 'permission-levels.scheme.changed'];
  for (const [path, destination] of [['/admin/webhooks', '/site'], [main + '/webhooks', '/main'],
    ['/projects/' + inactive.id + '/webhooks', '/unrelated']] as const)
    await response(await f.request(f.admin, path, 'POST', {name: 'События настроек работы', url: url + destination, events}), 201);
  const {live} = await response<WorkflowState>(await f.request(f.admin, main + '/workflow'), 200);
  const workflow = await response<{id: string}>(await f.request(f.admin, '/admin/workflow-schemes', 'POST',
    {name: 'Контроль отгрузки', description: '', scheme: live}), 201);
  await response(await f.request(f.admin, main + '/workflow/scheme', 'PUT', {schemeId: workflow.id}), 202);

  const level = {id: randomUUID(), name: 'Внутренняя проверка', principals: ['role:admin']};
  const security = await response<{id: string}>(await f.request(f.admin, '/admin/issue-security-schemes', 'POST', {
    name: 'Контроль доступа к отгрузке', description: '', levels: [level], defaultLevelId: level.id,
  }), 201);
  await response(await f.request(f.admin, main + '/permission-levels/scheme', 'PUT', {schemeId: security.id}), 200);

  const deadline = Date.now() + 7000;
  while (delivered.length < 6 && Date.now() < deadline) await delay(25);
  if (delivered.length !== 6) {
    t.diagnostic('scheme events: ' + JSON.stringify((await f.db.pool.query(
      "SELECT type FROM outbox_events WHERE type LIKE 'workflow.%' OR type LIKE 'permission-levels.%'")).rows));
    t.diagnostic('scheme deliveries: ' + JSON.stringify((await f.db.pool.query(
      'SELECT event_type,status,error_code FROM webhook_deliveries')).rows));
    t.diagnostic('outbox consumers: ' + JSON.stringify((await f.db.pool.query(
      "SELECT consumer,attempts FROM outbox_consumers WHERE consumer LIKE 'webhooks.%'")).rows));
  }
  assert.deepEqual(delivered.map(({path, body}) => ({path, object: body.objects[0]})).sort((a,b) =>
    JSON.stringify(a).localeCompare(JSON.stringify(b))), [
    {path: '/main', object: {kind: 'configuration-scheme', id: workflow.id, projectId: f.main.id,
      configuration: 'workflow', operation: 'attached'}},
    {path: '/site', object: {kind: 'configuration-scheme', id: workflow.id, configuration: 'workflow', operation: 'attached'}},
    {path: '/site', object: {kind: 'configuration-scheme', id: workflow.id, configuration: 'workflow', operation: 'created'}},
    {path: '/main', object: {kind: 'configuration-scheme', id: security.id, projectId: f.main.id,
      configuration: 'issue-security', operation: 'attached'}},
    {path: '/site', object: {kind: 'configuration-scheme', id: security.id, configuration: 'issue-security', operation: 'attached'}},
    {path: '/site', object: {kind: 'configuration-scheme', id: security.id, configuration: 'issue-security', operation: 'created'}},
  ].sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
  for (const {path, body} of delivered) {
    if (path !== '/main') continue;
    assert.equal(body.id, delivered.find(entry => entry.path === '/site' && entry.body.id === body.id)?.body.id);
    assert.equal(JSON.stringify(body).includes('role:admin'), false);
  }
});

test('scheme webhooks coalesce only objects from the same affected projects',async t=>{
  const f=await issueFixture(t);
  const other=await f.project('TRUCK');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  withWebhookEnv(t);
  const receiver=await webhookReceiver(t,({reply})=>reply.writeHead(204).end());
  const subscriptions=[];
  for(const projectId of [f.main.id,other.id]){
    const {item}=await response<{item:{id:string}}>(await f.request(f.admin,'/projects/'+projectId+'/webhooks','POST',{
      name:'Схемы маршрутов',url:receiver.url+'/'+projectId,events:['workflow.shared.changed'],
    }),201);
    subscriptions.push(item.id);
  }
  const plans=[randomUUID(),randomUUID(),randomUUID()];
  await f.db.transaction(async tx=>{
    for (const [index,schemeId] of plans.entries()) tx.publish({type:'workflow.shared.changed',payload:{
      schemeId,operation:'published',projectIds:[index===1?other.id:f.main.id],
    }});
  });
  const {rows:events}=await f.db.pool.query("SELECT id,type,payload FROM outbox_events WHERE payload->>'schemeId'=ANY($1::text[]) ORDER BY position",[plans]);
  assert.equal(events.length,3);
  for(const event of events) await f.app.get(WebhookEvents).enqueue(event);
  const objects=async(sub:string)=>(await f.db.pool.query<{targets:{schemeId:string}[]}>(
    'SELECT targets FROM webhook_deliveries WHERE subscription_id=$1 ORDER BY sequence',[sub])).rows.map(({targets})=>targets.map(o=>o.schemeId));
  assert.deepEqual(await objects(subscriptions[0]!),[[plans[0],plans[2]]]);
  assert.deepEqual(await objects(subscriptions[1]!),[[plans[1]]]);
});
