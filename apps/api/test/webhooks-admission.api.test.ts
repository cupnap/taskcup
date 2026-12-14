import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { issueFixture } from './issues-fixture';
import { createIssue, deliveries, subscribe, until, updateIssue, webhookReceiver, webhookIssueId, withWebhookEnv } from './fixtures/webhooks';

for (const {count, warm} of [{count:12,warm:true},{count:16,warm:true},{count:15,warm:false}]) {
  test(`live delivery under one second with ${count} ${warm ? 'previously healthy' : 'new'} hanging endpoints`, async t => {
    withWebhookEnv(t, {OUTBOUND_TIMEOUT_MS:'6000', WEBHOOK_RETRY_BASE_MS:'60000'});
    const f = await issueFixture(t);
    let hold = !warm;
    const receiver = await webhookReceiver(t, ({path,reply}) => {
      if (!hold || path === '/healthy') reply.writeHead(204).end();
    });
    for (let n=0; n<count; n++) await subscribe(f,receiver.url+'/hang/'+n);
    if (warm) {
      await subscribe(f,receiver.url+'/healthy',{events:['issue.created']});
      const first = await createIssue(f,'Разогрев склада');
      await updateIssue(f,first.key,{title:'Склад готов к приёмке'});
      await until(async () => {
        const {rowCount} = await f.db.pool.query(
          'SELECT id FROM webhook_subscriptions WHERE last_success_at IS NOT NULL',
        );
        return rowCount === count+1 || undefined;
      }, 'every endpoint had acknowledged a delivery');
      hold = true;
    }

    const first = await createIssue(f,'Первая партия со склада');
    const second = await createIssue(f,'Вторая партия со склада');
    await updateIssue(f,first.key,{title:'Первая партия готова'});
    await updateIssue(f,second.key,{title:'Вторая партия готова'});
    const hanging = () => receiver.requests.filter(r => r.path.startsWith('/hang/') && !r.reply.writableEnded && !r.reply.destroyed);
    await until(() => hanging().length >= 4 || undefined,'receivers are physically holding requests');
    await delay(1200);
    if (!warm) await subscribe(f,receiver.url+'/healthy',{events:['issue.created']});

    const start = performance.now();
    const urgent = await createIssue(f,'Срочная партия медикаментов');
    const sent = await until(() => receiver.requests.find(r => r.path === '/healthy' && webhookIssueId(r.body.objects[0]) === urgent.id),
      'live event did not reach the healthy endpoint', 7000);
    const latency = sent.time-start;
    const stalled = hanging().filter(r => sent.time-r.time >= 1000);
    t.diagnostic(`${stalled.length} requests open for at least a second, live delivery ${latency.toFixed(0)} ms`);
    assert.ok(latency < 1000,`live delivery took ${latency.toFixed(0)} ms`);
    assert.ok(stalled.length > 0,'requests are still hanging when the healthy endpoint receives its event');
    assert.ok(stalled.length <= 4,'requests hanging past one second share at most four slots');
  });
}

test('one success does not restore full admission to a recently failing endpoint', async t => {
  withWebhookEnv(t, {OUTBOUND_TIMEOUT_MS:'6000', WEBHOOK_RETRY_BASE_MS:'60000'});
  const f = await issueFixture(t);
  let mode: 'fail' | 'ok' | 'hold' = 'fail';
  const receiver = await webhookReceiver(t, ({path,reply}) => {
    if (path === '/alternating' && mode !== 'hold') reply.writeHead(mode === 'fail' ? 503 : 204).end();
  });
  const alternating = await subscribe(f,receiver.url+'/alternating');
  const issue = await createIssue(f,'Сверка документов');
  await updateIssue(f,issue.key,{title:'На согласовании'});
  await until(async () => (await deliveries(f,alternating.id)).find(job => job.status === 'retry'), 'first failure recorded');
  mode = 'ok';
  await f.db.pool.query("UPDATE webhook_deliveries SET available_at=now() WHERE subscription_id=$1 AND status='retry'",[alternating.id]);
  await until(async () => (await deliveries(f,alternating.id)).find(job => job.status === 'delivered'), 'single success recorded');

  for (let n=0; n<4; n++) await subscribe(f,receiver.url+'/hold/'+n,{events:['issue.created']});
  await createIssue(f,'Ожидает разгрузки');
  const open = await until(() => {
    const requests = receiver.requests.filter(r => r.path.startsWith('/hold/'));
    return requests.length === 4 ? requests : undefined;
  }, 'four receivers are holding requests');
  mode = 'hold';
  await updateIssue(f,issue.key,{title:'На повторной сверке'});
  const next = await until(async () => (await deliveries(f,alternating.id))[1], 'second edit is queued');
  await delay(300);
  assert.equal((await deliveries(f,alternating.id)).find(job => job.id === next.id)?.status,'pending',
    'a recent failure keeps the subscription in the bounded lane after one success');
  open[0]!.reply.writeHead(204).end();
  await until(() => receiver.requests.filter(r => r.path === '/alternating')[2], 'queued delivery starts when a bounded slot frees');
});
