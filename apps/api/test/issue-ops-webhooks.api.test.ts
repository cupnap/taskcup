import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {Issue, IssueOptions, WebhookPayload} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {createIssue, subscribe, until, webhookIssueId, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';

test('webhooks deliver one safe batch snapshot and the archived work item state change', async t => {
  const {request,admin,main} = await issueFixture(t);
  const previous = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (previous === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = previous;
  });
  const deliveries: WebhookPayload[] = [];
  const receiver = createServer((req,res) => {
    let input = '';
    req.setEncoding('utf8').on('data',chunk => {input += chunk;});
    req.on('end',() => {
      assert.match(String(req.headers['x-taskcup-signature']),/^t=\d+,v1=[a-f0-9]{64}$/);
      deliveries.push(JSON.parse(input) as WebhookPayload);
      res.writeHead(204).end();
    });
  });
  await new Promise<void>(resolve => receiver.listen(0,'127.0.0.1',resolve));
  t.after(() => {
    receiver.closeAllConnections();
    return new Promise<void>(resolve => receiver.close(() => resolve()));
  });
  const address = receiver.address();
  assert.ok(address && typeof address === 'object');
  const project = '/projects/' + main.id;
  const events = ['issue-ops.bulk.created','issue-ops.archived','issue-ops.restored'];
  await response(await request(admin,project + '/webhooks','POST',{
    name:'Журнал поставок',url:'http://127.0.0.1:' + address.port,events,
  }),201);
  const {items} = await response<{items:Issue[]}>(await request(admin,project + '/issue-ops/bulk-create','POST',{
    titles:['Подписать реестр','Проверить маршрут согласования'],
  }),201);
  const waitFor = async (event: WebhookPayload['event']) => {
    for (let attempt=0;attempt<150;attempt++) {
      const result = deliveries.find(delivery => delivery.event===event);
      if (result) return result;
      await delay(30);
    }
    assert.fail('Missing webhook ' + event);
  };
  assert.deepEqual((await waitFor('issue-ops.bulk.created')).objects.map(object => 'id' in object && object.id).sort(),
    items.map(issue => issue.id).sort());
  const issue = items[0]!;
  const path = '/issues/' + issue.key;
  await response(await request(admin,path+'/archive','POST'),204);
  assert.deepEqual((await waitFor('issue-ops.archived')).objects,[{kind:'issue',id:issue.id,key:issue.key,projectId:main.id}]);
  await response(await request(admin,path+'/restore-archive','POST'),204);
  assert.equal((await waitFor('issue-ops.restored')).objects.length,1);
});

test('standard webhook subscribers receive each bulk-created issue and archive, restore and move', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const source = await webhookReceiver(t, r => r.reply.writeHead(204).end());
  const target = await webhookReceiver(t, r => r.reply.writeHead(204).end());
  const destination = await f.project('DEPOT');
  const targetOptions = await response<IssueOptions>(await f.request(f.admin, `/projects/${destination.id}/issue-options`), 200);
  const hook = await subscribe(f, source.url, {events:['issue.created','issue.updated','issue.deleted']});
  await response(await f.request(f.admin, `/projects/${destination.id}/webhooks`, 'POST', {
    name:'Приём перемещённых задач', url:target.url, events:['issue.updated'],
  }),201);
  const {items} = await response<{items:Issue[]}>(await f.request(f.admin,`/projects/${f.main.id}/issue-ops/bulk-create`,'POST',{
    titles:['Подписать реестр','Уточнить график доставки','Сверить печать склада'],
  }),201);
  await until(() => source.requests.length === items.length || undefined, 'issue.created was not delivered for each bulk item');
  assert.ok(source.requests.every(({body}) => body.event === 'issue.created' && body.objects.length === 1));
  assert.deepEqual(source.requests.map(({body}) => webhookIssueId(body.objects[0])).sort(),items.map(({id}) => id).sort());
  assert.equal(new Set(source.requests.map(({body}) => body.id)).size, items.length);
  const {rows:[outbox]} = await f.db.pool.query<{types:string[]}>(`SELECT array_agg(type ORDER BY position) AS types FROM outbox_events
    WHERE writer_xid=(SELECT writer_xid FROM outbox_events WHERE type='issue-ops.bulk.created' ORDER BY position DESC LIMIT 1)`);
  assert.deepEqual(outbox?.types,['issue-ops.bulk.created']);
  const issue = items[0]!;
  const path = '/issues/' + issue.key;
  await response(await f.request(f.admin,path+'/archive','POST'),204);
  const archived = await until(() => source.requests[3]?.body, 'archive issue.updated');
  assert.equal(archived.event,'issue.updated');
  assert.deepEqual(archived.objects.map(webhookIssueId),[issue.id]);
  await response(await f.request(f.admin,path+'/restore-archive','POST'),204);
  const restored = await until(() => source.requests[4]?.body, 'restore issue.updated');
  assert.equal(restored.event,'issue.updated');
  assert.ok(restored.objects[0]?.kind === 'issue' && restored.objects[0].changes?.some(change => change.field === 'archivedAt'));
  await response(await f.request(f.admin,path,'DELETE'),204);
  await until(() => source.requests[5]?.body, 'trash issue.deleted');
  await response(await f.request(f.admin,path+'/restore-trash','POST'),204);
  const untrashed = await until(() => source.requests[6]?.body, 'restore from trash issue.updated');
  assert.equal(untrashed.event,'issue.updated');
  assert.ok(untrashed.objects[0]?.kind === 'issue' && untrashed.objects[0].changes?.some(change => change.field === 'deletedAt'));
  const moveOffset = source.requests.length;
  const moved = await response<Issue>(await f.request(f.admin,path+'/move','POST',{
    projectId:destination.id, typeId:targetOptions.types.find(type => type.isDefault)!.id,
  }),200);
  const arrival = await until(() => target.requests[0]?.body, 'destination issue.updated');
  const object = arrival.objects[0];
  assert.equal(arrival.event, 'issue.updated');
  assert.ok(object?.kind === 'issue');
  assert.equal(object.key,moved.key);
  assert.ok(object.changes?.some(change => change.field === 'projectId' && change.after === destination.id));
  assert.ok(object.changes?.some(change => change.field === 'key' && change.after === moved.key));
  const departure = await until(() => source.requests.slice(moveOffset).find(r => r.body.event === 'issue.deleted')?.body, 'source issue.deleted');
  assert.deepEqual(departure.objects,[{kind:'issue',id:issue.id,key:issue.key,projectId:f.main.id}]);
  const journal = await response<{items:{eventType:string}[]}>(await f.request(f.admin,
    `/projects/${f.main.id}/webhooks/${hook.id}/deliveries`),200);
  assert.ok(journal.items.some(row => row.eventType === 'issue.deleted'));
});

test('purging an issue clears stored webhook bodies even when the endpoint replies after the purge', async t => {
  withWebhookEnv(t);
  const f=await issueFixture(t);
  const receiver=await webhookReceiver(t, () => undefined);
  const hook=await subscribe(f,receiver.url,{events:['issue.created']});
  const issue=await createIssue(f,'Удаляемый протокол проверки');
  const live=await until(() => receiver.requests[0], 'webhook request started');
  const historicalBodies=async () => (await f.db.pool.query<{request_body:string|null;response_body:string|null;status:string}>(
    `SELECT a.request_body,a.response_body,d.status FROM webhook_attempts a JOIN webhook_deliveries d ON d.id=a.delivery_id
     WHERE d.subscription_id=$1 AND d.event_id=$2`,[hook.id,live.body.id],
  )).rows;
  assert.match((await historicalBodies())[0]?.request_body ?? '',/Удаляемый протокол проверки/);
  const path='/issues/'+issue.key;
  await response(await f.request(f.admin,path,'DELETE'),204);
  await response(await f.request(f.admin,path+'/purge-trash','POST',{confirm:true}),204);
  assert.deepEqual(await historicalBodies(),[{request_body:null,response_body:null,status:'running'}]);
  live.reply.writeHead(200).end('Удаляемый протокол проверки');
  await until(async () => (await historicalBodies())[0]?.status === 'delivered' || undefined, 'late webhook response settled');
  assert.deepEqual(await historicalBodies(),[{request_body:null,response_body:null,status:'delivered'}]);
});

test('bulk archive projects bounded issue.updated deliveries from one completion event', async t => {
  withWebhookEnv(t);
  const f=await issueFixture(t);
  const receiver=await webhookReceiver(t,r => r.reply.writeHead(204).end());
  await subscribe(f,receiver.url,{events:['issue-ops.bulk.archived','issue.updated']});
  const base='/projects/'+f.main.id+'/issue-ops';
  async function createBatch(first: number, count: number) {
    return (await response<{items:Issue[]}>(await f.request(f.admin,base+'/bulk-create','POST',{
      titles:Array.from({length:count},(_,i) => 'Поставка на склад № '+(first+i)),
    }),201)).items;
  }
  const items=[...await createBatch(1,30),...await createBatch(31,21)];
  const job=await response<{id:string}>(await f.request(f.admin,base+'/archive/bulk','POST',{
    keys:items.map(({key}) => key),
  }),202);
  await until(() => receiver.requests.length===3 || undefined,'standard archive batches and completion webhook',10000);
  const updates=receiver.requests.filter(r => r.body.event==='issue.updated');
  assert.deepEqual(updates.map(r => r.body.objects.length).sort((a,b) => a-b),[1,50]);
  const archived=updates.flatMap(r => r.body.objects);
  assert.deepEqual(archived.map(webhookIssueId).sort(),items.map(({id}) => id).sort());
  assert.ok(archived.every(object => object.kind==='issue' && object.changes?.some(change => change.field==='archivedAt')));
  const completion=receiver.requests.find(r => r.body.event==='issue-ops.bulk.archived');
  assert.deepEqual(completion?.body.objects,[{kind:'issue-archive-job',id:job.id,projectId:f.main.id}]);
  const {rows}=await f.db.pool.query(
    "SELECT id FROM outbox_events WHERE type='issue-ops.bulk.archived' AND payload->>'jobId'=$1",[job.id],
  );
  assert.equal(rows.length,1);
});
