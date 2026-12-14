import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { AuditEntry, Issue, Page, WebhookCreate, WebhookDelivery, WebhookDeliveryDetail, WebhookPayload } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

function env(t: TestContext, key: string, value: string) {
  const old = process.env[key];
  process.env[key] = value;
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
}

async function fixture(t: TestContext, events: WebhookCreate['events']) {
  env(t, 'OUTBOUND_ALLOWLIST', '127.0.0.1');
  const f = await issueFixture(t);
  const received: WebhookPayload[] = [];
  let status = 422;
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      received.push(JSON.parse(raw));
      res.writeHead(status, {'content-type':'text/plain'}).end(
        raw + ' ' + String(req.headers['x-taskcup-signature']) + ' operator@warehouse.example ' + 'x'.repeat(5000),
      );
    });
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    receiver.closeAllConnections();
    return new Promise<void>(resolve => receiver.close(() => resolve()));
  });
  const addr = receiver.address();
  assert.ok(addr && typeof addr === 'object');
  const base = '/projects/' + f.main.id + '/webhooks';
  const {item, secret} = await response<{item:{id:string};secret:string}>(
    await f.request(f.admin, base, 'POST', {name:'Складская доставка', url:'http://127.0.0.1:' + addr.port, events}), 201,
  );
  const hook = base + '/' + item.id;
  const journal = hook + '/deliveries';
  const details = (id: string) => f.request(f.admin, journal+'/'+id).then(res => response<WebhookDeliveryDetail>(res,200));
  const log = (query = '') => f.request(f.admin, journal+query).then(res => response<Page<WebhookDelivery>>(res,200));
  async function complete(id: string) {
    const deadline = Date.now()+5000;
    for (;;) {
      const entry = await details(id);
      if (entry.delivery.finishedAt) return entry;
      assert.ok(Date.now() < deadline, 'delivery must finish');
      await delay(25);
    }
  }
  return {...f,id:item.id,secret,hook,journal,received,details,log,complete,accept:() => { status = 200; }};
}

test('webhook journal shows bounded sanitized attempts, idempotent event IDs on manual replay, pages and audit', async t => {
  const f = await fixture(t,['issue.created']);
  const start = new Date().toISOString();
  const pending = await response<WebhookDelivery>(await f.request(f.admin,f.hook+'/test','POST'),201);
  assert.equal(pending.eventType,'webhook.test');
  const failed = await f.complete(pending.id);
  assert.equal(failed.delivery.status,'failed');
  assert.equal(failed.delivery.attemptCount,1);
  assert.equal(failed.attempts[0]?.responseCode,422);
  assert.ok((failed.attempts[0]?.durationMs ?? -1) >= 0);
  assert.equal(JSON.parse(failed.attempts[0]!.requestBody!).id,pending.eventId);
  assert.equal(failed.attempts[0]?.requestHeaders['content-type'],'application/json');
  assert.ok(!JSON.stringify(failed).includes('x-taskcup-signature'));
  assert.ok(!JSON.stringify(failed).includes('operator@warehouse.example'));
  assert.ok(!JSON.stringify(failed).includes(',v1='));
  assert.ok(Buffer.byteLength(failed.attempts[0]!.responseBody!) <= 4096);
  assert.ok(!JSON.stringify(failed).includes(f.secret));

  f.accept();
  const attemptedAgain = await response<WebhookDelivery>(await f.request(f.admin,f.journal+'/'+pending.id+'/retry','POST',{}),201);
  assert.equal(attemptedAgain.replayOf,pending.id);
  assert.notEqual(attemptedAgain.id,pending.id);
  assert.equal(attemptedAgain.eventId,pending.eventId);
  assert.equal((await f.complete(attemptedAgain.id)).delivery.status,'delivered');
  assert.deepEqual(f.received.map(event => event.id),[pending.eventId,pending.eventId]);
  assert.deepEqual((await f.log('?status=failed&from='+encodeURIComponent(start))).items.map(item => item.id),[pending.id]);
  assert.deepEqual((await f.log('?to=2021-04-05T01:02:03.123456Z')).items,[]);
  const first = await f.log('?limit=1');
  assert.equal(first.items[0]?.id,attemptedAgain.id);
  assert.ok(first.nextCursor);
  assert.equal((await f.log('?limit=1&cursor='+first.nextCursor)).items[0]?.id,pending.id);
  await rejected(await f.request(f.admin, f.journal+'?status=unknown'),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin, f.journal+'?from=2021-02-30T01:02:03Z'),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin, f.journal+'/ошибка'),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin, f.journal+'/'+randomUUID()),404,'NOT_FOUND');
  await rejected(await f.request(f.viewer, f.journal),403,'FORBIDDEN');
  await rejected(await f.request(f.outsider, f.journal),404,'NOT_FOUND');

  await response(await f.request(f.admin,f.hook,'PATCH',{name:'Пересчёт склада'}),200);
  const rotated = await response<{secret:string}>(await f.request(f.admin,f.hook+'/rotate','POST',{overlapSeconds:60}),201);
  await response(await f.request(f.admin,f.hook,'DELETE'),204);
  await rejected(await f.request(f.admin,f.journal),404,'NOT_FOUND');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const audit = await response<Page<AuditEntry>>(await f.request(f.admin,'/admin/audit?action=webhook.project.manage'),200);
  assert.deepEqual(audit.items.map(row => [row.details.method,row.details.route.split(':webhookId').at(-1),row.objectId]),[
    ['DELETE','',f.id],
    ['POST','/rotate',f.id],
    ['PATCH','',f.id],
    ['POST','/deliveries/:deliveryId/retry',attemptedAgain.id],
    ['POST','/test',pending.id],
    ['POST','/projects/:projectId/webhooks',f.id],
  ]);
  assert.ok(audit.items.every(item => item.actorId === f.admin.id && item.projectId === f.main.id));
  const serialized = JSON.stringify(audit);
  for (const sentinel of [f.secret,rotated.secret,'Пересчёт склада','127.0.0.1:'])
    assert.ok(!serialized.includes(sentinel));
});

test('journal omits a now-hidden issue and strips custom fields that left the issue schema', async t => {
  const f = await fixture(t,['issue.created']);
  f.accept();
  const custom = 'Договор на 1830 единиц';
  const field = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/custom-fields','POST',
    {name:'Внутренняя пометка',kind:'text'}),201);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',
    {title:'Июньский реестр склада',extensions:{customFields:{[field.id]:custom}}}),201);
  const deadline = Date.now()+5000;
  let item: WebhookDelivery | undefined;
  while (!(item = (await f.log('?status=delivered')).items[0])) {
    assert.ok(Date.now() < deadline, 'delivery must appear in journal');
    await delay(25);
  }
  assert.ok(JSON.stringify(await f.details(item.id)).includes(custom));
  const recorded = (await f.details(item.id)).attempts[0]!.requestBody!;
  const legacy = JSON.stringify(JSON.parse(recorded), (key,value:unknown) => key === 'descriptionDocument' ? undefined : value, 2);
  await f.db.pool.query('UPDATE webhook_attempts SET request_body=$1 WHERE delivery_id=$2',[legacy,item.id]);
  assert.equal((await f.details(item.id)).attempts[0]?.requestBody,legacy);
  await response(await f.request(f.admin,'/issues/'+issue.key,'PATCH',{extensions:{customFields:{[field.id]:null}}}),200);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/custom-fields/'+field.id,'DELETE'),204);
  const redacted = await f.details(item.id);
  assert.ok(!JSON.stringify(redacted).includes(custom));
  assert.ok(redacted.attempts[0]?.requestBody?.includes(issue.key));
  assert.equal(redacted.attempts[0]?.responseBody,null);
  assert.ok(!redacted.attempts[0]?.requestBody?.includes('descriptionDocument'));

  await f.db.pool.query("UPDATE project_members SET role='admin' WHERE project_id=$1 AND user_id=$2",[f.main.id,f.member.id]);
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',
    {name:'Логистика с ограниченным доступом',principals:['user:'+f.admin.id]}),201);
  await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId:level.id}),204);
  assert.equal((await f.log()).items[0]?.id,item.id);
  assert.deepEqual(await response(await f.request(f.member,f.journal),200),{items:[],nextCursor:null});
  await rejected(await f.request(f.member,f.journal+'/'+item.id),404,'NOT_FOUND');
  await rejected(await f.request(f.member,f.journal+'/'+item.id+'/retry','POST'),404,'NOT_FOUND');
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels/'+level.id,'PATCH',
    {principals:['user:'+f.member.id]}),200);
  assert.equal((await response<Issue>(await f.request(f.member,'/issues/'+issue.key),200)).id,issue.id);
  await rejected(await f.request(f.member,f.journal+'/'+item.id),404,'NOT_FOUND');
});

test('webhook retention purges finished attempts without allowing a durable event to be delivered twice', async t => {
  env(t,'WEBHOOK_LOG_RETENTION_DAYS','1');
  const f = await fixture(t,['issue.created']);
  f.accept();
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Архив ноября'}),201);
  const deadline = Date.now()+5000;
  let item: WebhookDelivery | undefined;
  while (!(item = (await f.log('?status=delivered')).items[0])) {
    assert.ok(Date.now()<deadline, 'delivery must appear in journal');
    await delay(25);
  }
  const keeper = await response<WebhookDelivery>(await f.request(f.admin,f.hook+'/test','POST'),201);
  const rotated = await response<{secret:string}>(await f.request(f.admin,f.hook+'/rotate','POST',{overlapSeconds:60}),201);
  await f.complete(keeper.id);
  await f.db.pool.query("UPDATE webhook_deliveries SET finished_at=now()-interval '2 days' WHERE id=$1",[item.id]);
  await f.db.pool.query("UPDATE webhook_subscriptions SET previous_secret_until=now()-interval '1 second' WHERE id=$1",[f.id]);
  const {WebhookRetention} = await import('../src/modules/webhooks/retention');
  const {WebhookEvents} = await import('../src/modules/webhooks/events');
  await f.app.get(WebhookRetention).purge();
  const encrypted = await f.db.pool.query("SELECT reference FROM integration_secrets WHERE namespace='webhook'");
  assert.deepEqual(encrypted.rows,[{reference:f.id}]);
  assert.equal((await f.db.pool.query('SELECT 1 FROM webhook_attempts WHERE delivery_id=$1',[item.id])).rowCount,0);
  await f.app.get(WebhookEvents).enqueue({
    id:item.eventId,type:'issue.created',payload:{projectId:f.main.id,issueId:issue.id,actorId:f.admin.id},
  });
  assert.equal((await f.db.pool.query('SELECT 1 FROM webhook_deliveries WHERE event_id=$1',[item.eventId])).rowCount,0);
  assert.deepEqual((await f.log()).items.map(row=>row.id),[keeper.id]);
  await rejected(await f.request(f.admin,f.journal+'/'+item.id),404,'NOT_FOUND');
  assert.ok(!JSON.stringify(await f.details(keeper.id)).includes(rotated.secret));
});
