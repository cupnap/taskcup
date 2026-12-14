import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Logger } from '@nestjs/common';
import type { CustomFieldDefinition, IssueOptions, WebhookSubscription } from '@taskcup/shared';
import { createApp } from '../src/bootstrap';
import { WebhookRetention } from '../src/modules/webhooks/retention';
import { WebhookWorker } from '../src/modules/webhooks/worker';
import { issueFixture, rejected, response } from './issues-fixture';
import {
  createIssue, deliveries, subscribe, until, updateIssue, webhookPath, webhookReceiver, webhookIssueId, withWebhookEnv, type WebhookFixture,
} from './fixtures/webhooks';

test('a hanging receiver accumulates events without slowing users, other subscriptions or other issue streams', async t => {
  withWebhookEnv(t, {OUTBOUND_TIMEOUT_MS:'3000',WEBHOOK_SUBSCRIPTION_CONCURRENCY:'2'});
  const f = await issueFixture(t);
  let held = true;
  const receiver = await webhookReceiver(t, ({body,path,reply}) => {
    const object = body.objects[0];
    if (path === '/blocked' && held && object?.kind === 'issue' && object.key === pinned.key) return;
    reply.writeHead(204).end();
  });
  const pinned = await createIssue(f, 'Поставить опломбированные контейнеры');
  const free = await createIssue(f, 'Сверить свободные контейнеры');
  const slow = await subscribe(f, receiver.url+'/blocked');
  const fast = await subscribe(f, receiver.url+'/healthy');
  await updateIssue(f,pinned.key,{title:'Ожидает забора'});
  const first = await until(() => receiver.requests.find(v => v.path === '/blocked'), 'first network attempt');
  const start = performance.now();
  for (const phase of ['Регистрация', 'Таможенная проверка', 'Готов к отправке'])
    await updateIssue(f,pinned.key,{title:phase});
  await updateIssue(f,free.key,{title:'Сверено, передать на отгрузку'});
  const elapsed = performance.now()-start;
  assert.ok(elapsed < 1000, `mutation requests took ${Math.round(elapsed)} ms while the receiver was held`);
  await until(async () => {
    const jobs = await deliveries(f,fast.id);
    return jobs.length === 5 && jobs.every(job => job.status === 'delivered') ? jobs : undefined;
  }, 'healthy subscription processed all events', 2500);
  await until(async () => {
    const jobs = await deliveries(f,slow.id);
    return jobs.length === 5 && jobs[4]?.status === 'delivered' ? jobs : undefined;
  }, 'free issue stream processed while sibling is held', 2500);
  const blocked = (await deliveries(f,slow.id)).filter(job => job.issue_ids.includes(pinned.id));
  assert.deepEqual(blocked.map(job => job.status), ['running','pending','pending','pending']);
  held = false;
  first.reply.writeHead(204).end();
  await until(async () => (await deliveries(f,slow.id)).every(job => job.status === 'delivered') || undefined,
    'ordered backlog drained');
  const pinnedEvents = receiver.requests.filter(({path,body}) => path === '/blocked' && webhookIssueId(body.objects[0]) === pinned.id);
  assert.deepEqual(pinnedEvents.map(({body}) => body.id), blocked.map(job => job.event_id));
});

for (const scenario of ['first contact','HTTP 503','HTTP 204','registration of a new healthy endpoint']) {
  test('eight hanging subscriptions leave capacity for live deliveries after '+scenario, async t => {
    withWebhookEnv(t, {OUTBOUND_TIMEOUT_MS:'6000', WEBHOOK_RETRY_BASE_MS:'60000'});
    const f = await issueFixture(t);
    const cold = scenario === 'registration of a new healthy endpoint';
    let warmup = scenario.startsWith('HTTP ');
    let hold = true;
    const receiver = await webhookReceiver(t, ({path,reply}) => {
      if (path === '/healthy' || !hold) reply.writeHead(204).end();
      else if (warmup) reply.writeHead(scenario === 'HTTP 503' ? 503 : 204).end();
    });
    for (let n=0; n<8; n++) await subscribe(f,receiver.url+'/hang/'+n);
    const healthy = cold ? undefined : await subscribe(f,receiver.url+'/healthy',{events:['issue.created']});
    if (warmup) {
      const issue = await createIssue(f,'Вчерашняя отгрузка');
      await updateIssue(f,issue.key,{title:'Ошибка маршрута на складе'});
      await until(async () => {
        const {rowCount} = await f.db.pool.query(
          "SELECT id FROM webhook_subscriptions WHERE events=ARRAY['issue.updated'] AND coalesce(failure_since,last_success_at) IS NOT NULL",
        );
        return rowCount === 8 || undefined;
      },'all eight endpoint responses were recorded');
      warmup = false;
    }
    const first = await createIssue(f,'Первая партия');
    const second = await createIssue(f,'Вторая партия');
    if (healthy) await until(async () => (await deliveries(f,healthy.id)).some(d => d.issue_ids.includes(second.id) && d.status === 'delivered') || undefined,
      'healthy endpoint has acknowledged the preceding event');
    await updateIssue(f,first.key,{title:'Первая партия готова'});
    await updateIssue(f,second.key,{title:'Вторая партия готова'});
    const inFlight = () => receiver.requests.filter(r => r.path.startsWith('/hang/') && !r.reply.writableEnded && !r.reply.destroyed);
    await until(() => inFlight().length >= 4 || undefined,'four receivers are holding requests open');
    // Allow the pump to fill every slot that these subscriptions can use.
    await delay(450);
    if (cold) await subscribe(f,receiver.url+'/healthy',{events:['issue.created']});
    const start = performance.now();
    const urgent = await createIssue(f,'Срочная партия медикаментов');
    const sent = await until(() => receiver.requests.find(r => r.path === '/healthy' && webhookIssueId(r.body.objects[0]) === urgent.id),
      'healthy subscription must receive the live event within two seconds while receivers hang', 2000);
    assert.ok(sent.time-start < 2000);
    assert.ok(inFlight().length > 0, 'receivers are still waiting when the live delivery arrives');
    if (scenario === 'HTTP 503') assert.ok(inFlight().length <= 4, 'failing receivers share at most four of sixteen slots');
    t.diagnostic(`${inFlight().length} hanging requests, live delivery ${Math.round(sent.time-start)} ms`);
    hold = false;
    for (const request of inFlight()) request.reply.writeHead(204).end();
    await until(async () => {
      const {rowCount} = await f.db.pool.query("SELECT id FROM webhook_deliveries WHERE status IN ('running','pending')");
      return rowCount === 0 || undefined;
    },'outstanding requests drained');
  });
}

test('a receiver taking two minutes times out; 408, 429 and 5xx retry, 422 terminates', async t => {
  withWebhookEnv(t, {OUTBOUND_TIMEOUT_MS:'250',WEBHOOK_RETRY_BASE_MS:'3000'});
  const f = await issueFixture(t);
  const receiver = await webhookReceiver(t, ({path,reply}) => {
    if (path === '/two-minutes') {
      const timer = setTimeout(() => reply.writeHead(204).end(), 120000);
      timer.unref();
      reply.once('close', () => clearTimeout(timer));
      return;
    }
    reply.writeHead(Number(path.slice(1))).end();
  });
  const subscriptions = await Promise.all(['two-minutes','408','429','503','422'].map(path => subscribe(f, receiver.url+'/'+path)));
  const issue = await createIssue(f,'Перетарить раствор для отгрузки');
  await updateIssue(f,issue.key,{title:'Раствор расфасован'});
  const expected = ['OUTBOUND_TIMEOUT','WEBHOOK_HTTP_ERROR','WEBHOOK_HTTP_ERROR','WEBHOOK_HTTP_ERROR','WEBHOOK_HTTP_ERROR'];
  for (const [index, item] of subscriptions.entries()) {
    const status = index === 4 ? 'failed' : 'retry';
    const job = await until(async () => (await deliveries(f,item.id)).find(job => job.status === status),
      'receiver status produces '+status, 2000);
    assert.equal(job.error_code,expected[index]);
    assert.equal(job.attempt_count,1);
  }
  assert.equal(receiver.requests.length,5);
});

test('410 revokes pending work, disables the subscription and suppresses new events', async t => {
  withWebhookEnv(t, {WEBHOOK_SUBSCRIPTION_CONCURRENCY:'1'});
  const f = await issueFixture(t);
  const receiver = await webhookReceiver(t, () => {});
  const item = await subscribe(f, receiver.url);
  const issue = await createIssue(f,'Терминал принимает палеты');
  await updateIssue(f,issue.key,{title:'Перевод на другой терминал'});
  const first = await until(() => receiver.requests[0], 'receiver reached');
  await updateIssue(f,issue.key,{title:'Терминал закрыт'});
  await until(async () => (await deliveries(f,item.id)).find(job => job.status === 'pending'), 'pending second edit');
  first.reply.writeHead(410).end();
  await until(async () => {
    const rows = await deliveries(f,item.id);
    return rows[0]?.status === 'failed' && rows[1]?.status === 'cancelled' ? rows : undefined;
  }, '410 has disabled and cancelled work');
  const route = webhookPath(f)+'/'+item.id;
  const saved = await response<WebhookSubscription>(await f.request(f.admin,route),200);
  assert.equal(saved.state,'disabled');
  assert.equal(saved.pauseReason,'endpoint_gone');
  await updateIssue(f,issue.key,{title:'Перенаправить в Казань'});
  await updateIssue(f,issue.key,{title:'Терминал нового маршрута подтверждён'});
  await delay(250);
  assert.equal(receiver.requests.length,1);
  assert.equal((await deliveries(f,item.id)).length,2);
});

for (const operation of ['disabled','deleted']) {
  test('pending webhook delivery is cancelled when the subscription is '+operation, async t => {
    withWebhookEnv(t, {WEBHOOK_SUBSCRIPTION_CONCURRENCY:'1'});
    const f = await issueFixture(t);
    const receiver = await webhookReceiver(t, () => {});
    const item = await subscribe(f,receiver.url);
    const route = webhookPath(f)+'/'+item.id;
    const issue = await createIssue(f,'Спроектировать связь терминалов');
    await updateIssue(f,issue.key,{title:'Проверить совместимость расчётов'});
    const first = await until(() => receiver.requests[0], 'first attempt is in flight');
    await updateIssue(f,issue.key,{title:'Объединить ведомости'});
    const pending = await until(async () => (await deliveries(f,item.id)).find(job => job.status === 'pending'), 'pending edit');
    if (operation === 'deleted') await response(await f.request(f.admin,route,'DELETE'),204);
    else await response(await f.request(f.admin,route,'PATCH',{enabled:false}),200);
    first.reply.writeHead(503).end();
    await until(async () => {
      const attempts = await deliveries(f,item.id);
      return attempts.every(job => job.status === 'cancelled') ? attempts : undefined;
    }, 'all pending and unsuccessful in-flight attempts are cancelled');
    if (operation === 'deleted') await rejected(await f.request(f.admin,route),404,'NOT_FOUND');
    else await response(await f.request(f.admin,route,'PATCH',{enabled:true}),200);
    await delay(250);
    assert.equal(receiver.requests.length,1);
    const cancelled = (await deliveries(f,item.id)).find(job => job.id === pending.id);
    assert.equal(cancelled?.attempt_count,0);
  });
}

async function withDeliverySlotsHeld(f: WebhookFixture, work: () => Promise<void>) {
  // A transaction holding row locks would pin the outbox snapshot and prevent enqueue.
  const {rows} = await f.db.pool.query<{slot:number}>('DELETE FROM webhook_claim_slots WHERE delivery_id IS NULL RETURNING slot');
  assert.equal(rows.length,16,'all slots were idle before suspending delivery');
  try {
    await work();
  } finally {
    await f.db.pool.query('INSERT INTO webhook_claim_slots(slot) SELECT unnest($1::int[])',[rows.map(row => row.slot)]);
  }
}

test('one maintenance cycle restores a missing stream head and preserves delivery order', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const receiver = await webhookReceiver(t, ({reply}) => { reply.writeHead(204).end(); });
  const item = await subscribe(f,receiver.url);
  const issue = await createIssue(f,'Перемещение контейнеров');
  const ready = async () => (await f.db.pool.query<{ready:boolean}>(
    'SELECT ready FROM webhook_deliveries WHERE subscription_id=$1 ORDER BY sequence',[item.id],
  )).rows.map(job => job.ready);
  await withDeliverySlotsHeld(f, async () => {
    await updateIssue(f,issue.key,{title:'Контейнеры готовы'});
    await updateIssue(f,issue.key,{title:'Контейнеры отправлены'});
    await until(async () => (await ready()).length === 2 || undefined,'both edits are queued');
    assert.deepEqual(await ready(),[true,false]);
    const [head] = await deliveries(f,item.id);
    await f.db.transaction(async ({client}) => {
      await client.query('SELECT id FROM webhook_subscriptions WHERE id=$1 FOR UPDATE',[item.id]);
      await client.query('UPDATE webhook_deliveries SET ready=false WHERE id=$1',[head!.id]);
    });
    assert.deepEqual(await ready(),[false,false]);
    const warn = t.mock.method(Logger.prototype,'warn',() => {});
    await f.app.get(WebhookRetention).purge();
    assert.deepEqual(await ready(),[true,false], 'the head is restored without promoting its successor');
    assert.ok(warn.mock.calls.some(call => /restored 1 webhook stream head/i.test(String(call.arguments[0]))));
  });
  const jobs = await deliveries(f,item.id);
  await until(() => receiver.requests.length === 2 || undefined,'both edits were delivered');
  assert.deepEqual(receiver.requests.map(({body}) => body.id),jobs.map(job => job.event_id));
});

test('the queued payload uses current issue visibility, field context and TQL, and batches visible issue objects', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const receiver = await webhookReceiver(t, ({reply}) => { reply.writeHead(204).end(); });
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {rows:[bot]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO users(name,email,service_account) VALUES('Робот склада','warehouse-bot@example.test',true) RETURNING id",
  );
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[f.main.id,bot!.id]);
  const fieldRoute = '/projects/'+f.main.id+'/custom-fields';
  const field = await response<CustomFieldDefinition>(await f.request(f.admin,fieldRoute,'POST',{name:'Внутренний уровень доступа',kind:'text'}),201);
  const leveled = await createIssue(f,'Недоступный акт сверки',{labels:['route-a','route-b']});
  const visible = await createIssue(f,'Согласованная отправка',{labels:['route-b'],extensions:{customFields:{[field.id]:'Внутренний код склада 156'}}});
  assert.deepEqual(visible.extensions?.customFields,{[field.id]:'Внутренний код склада 156'});
  const filtered = await createIssue(f,'Документы исходного маршрута',{labels:['route-a']});
  const otherVisible = await createIssue(f,'Упаковка совместной отправки',{labels:['route-b']});
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',
    {name:'Внутренняя проверка',principals:['role:admin']}),201);
  const item = await subscribe(f,receiver.url,{actorId:bot!.id, tql:'labels IN (route-a)'});

  await withDeliverySlotsHeld(f, async () => {
    await updateIssue(f,leveled.key,{title:'Скрытый акт № 256'});
    await updateIssue(f,visible.key,{title:'Подтверждение отправки',extensions:{customFields:{[field.id]:'Новый внутренний код склада 157'}}});
    await updateIssue(f,filtered.key,{title:'Документы больше не отправляются'});
    await f.db.transaction(async ({publish}) => {
      for (const id of [leveled.id,visible.id,otherVisible.id])
        publish({type:'issue.updated',payload:{projectId:f.main.id,issueId:id,actorId:f.admin.id,fields:['title']}});
    });
    await until(async () => {
      const rows = await deliveries(f,item.id);
      return rows.length === 4 && rows.every(row => row.status === 'pending') ? rows : undefined;
    }, 'events queued before the permission and filter changes');
    await response(await f.request(f.admin,'/issues/'+leveled.key+'/security','PUT',{levelId:level.id}),204);
    const options = await response<IssueOptions>(await f.request(f.admin,f.options),200);
    await response(await f.request(f.admin,fieldRoute+'/'+field.id,'PATCH',
      {typeIds:[options.types.find(type => type.id !== visible.typeId)!.id]}),200);
    await response(await f.request(f.admin,webhookPath(f)+'/'+item.id,'PATCH',{tql:'labels IN (route-b)'}),200);
  });
  const queued = await until(async () => {
    const rows = await deliveries(f,item.id);
    return rows.length === 4 && rows.every(row => ['skipped','delivered'].includes(row.status)) ? rows : undefined;
  }, 'updated rules applied to existing queue');
  assert.deepEqual(queued.map(row => row.status),['skipped','delivered','skipped','delivered']);
  assert.equal(receiver.requests.length,2);
  const [single,bulk] = receiver.requests;
  const sentBulk = await f.db.pool.query<{events:number}>(
    `SELECT count(*)::int AS events FROM webhook_deliveries
     WHERE subscription_id=$1 AND issue_ids @> ARRAY[$2::uuid,$3::uuid,$4::uuid]`,
    [item.id,leveled.id,visible.id,otherVisible.id],
  );
  assert.equal(sentBulk.rows[0]!.events,1);
  assert.deepEqual(single!.body.objects.map(webhookIssueId),[visible.id]);
  assert.deepEqual(new Set(bulk!.body.objects.map(webhookIssueId)),new Set([visible.id,otherVisible.id]));
  const one = single!.body.objects[0];
  assert.equal(one?.kind,'issue');
  assert.deepEqual(one.changes,[{field:'title',before:'Согласованная отправка',after:'Подтверждение отправки'}]);
  for (const {body} of receiver.requests) {
    const text = JSON.stringify(body);
    assert.ok(!text.includes(leveled.id) && !text.includes(field.id) && !text.includes('внутренний код'));
  }
  await withDeliverySlotsHeld(f, async () => {
    await updateIssue(f,otherVisible.key,{title:'Новое событие перед отключением учётки'});
    await until(async () => (await deliveries(f,item.id)).find(row => row.status === 'pending'), 'service account work queued');
    await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[bot!.id]);
  });
  const suspended = await until(async () => {
    const saved = await response<WebhookSubscription>(await f.request(f.admin,webhookPath(f)+'/'+item.id),200);
    return saved.state === 'paused' ? saved : undefined;
  }, 'inactive service account pauses subscription');
  assert.equal(suspended.pauseReason,'actor_access');
  assert.equal(receiver.requests.length,2);
});

test('SSRF policy is enforced at save and at delivery, and invalid input uses the normal error envelope', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const receiver = await webhookReceiver(t, ({reply}) => { reply.writeHead(204).end(); });
  const path = webhookPath(f);
  const input = {name:'Терминал',url:receiver.url,events:['issue.updated']};
  await rejected(await f.request(f.admin,path,'POST',{...input,tql:'status NOT a value'}),400,'TQL_INVALID');
  await rejected(await f.request(f.admin,path,'POST',{...input,url:'http://169.254.169.254/test'}),400,'OUTBOUND_ADDRESS');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await rejected(await f.request(f.admin,path,'POST',{...input,actorId:randomUUID()}),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,path+'/not-a-uuid','PATCH',{name:'Изменение'}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,path+'/'+randomUUID(),'PATCH',{name:'Изменение'}),404,'NOT_FOUND');
  const item = await subscribe(f,receiver.url);
  const issue = await createIssue(f,'Интеграция распределения работ');
  process.env.OUTBOUND_ALLOWLIST = '';
  await updateIssue(f,issue.key,{title:'Расширенная интеграция распределения работ'});
  const job = await until(async () => (await deliveries(f,item.id)).find(job => job.status === 'failed'), 'blocked at delivery');
  assert.equal(job.error_code,'OUTBOUND_ADDRESS');
  assert.equal(receiver.requests.length,0);
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  await updateIssue(f,issue.key,{title:'Маршрут снова разрешён'});
  await until(() => receiver.requests[0], 'approved route receives public events');
});

test('a killed API leaves a recoverable attempt and two active replicas do not duplicate a live claim', async t => {
  withWebhookEnv(t,{OUTBOUND_TIMEOUT_MS:'10000'});
  // Start this API's worker after the restarted child acknowledges the interrupted event.
  const f = await issueFixture(t, async () => {
    const app = await createApp();
    t.mock.method(app.get(WebhookWorker), 'onApplicationBootstrap', async () => {});
    return app;
  });
  const receiver = await webhookReceiver(t, () => {});
  const item = await subscribe(f,receiver.url);
  const issue = await createIssue(f,'Перевозка по графику');
  const path = '/issues/'+issue.key;
  await updateIssue(f,issue.key,{title:'Записаться на перевозку'});
  await until(async () => (await deliveries(f,item.id)).find(job => job.status === 'pending'), 'edit waiting for claim');

  const replicas = new Set<{stop(): void; exited: Promise<unknown[]>}>();
  async function replica(applicationName: string) {
    const database = new URL(process.env.DATABASE_URL!);
    database.searchParams.set('application_name',applicationName);
    const child = fork(join(__dirname,'fixtures/webhook-replica.ts'), [], {
      execArgv:['--import','tsx'],env:{...process.env,DATABASE_URL:database.toString()},stdio:['ignore','ignore','inherit','ipc'],
    });
    const exited = once(child,'exit');
    replicas.add({
      stop() { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); },
      exited,
    });
    const [{base}] = await Promise.race([
      once(child,'message',{signal:AbortSignal.timeout(8000)}) as Promise<[{base:string}]>,
      exited.then(([code, signal]) => {throw Error('Replica startup exited: '+String(code ?? signal));}),
    ]);
    return {child,exited,base};
  }

  try {
    const one = await replica('webhook-matrix-original');
    const first = await until(() => receiver.requests[0], 'initial delivery reached the receiver');
    const queued = await f.db.pool.query<{status:string; event_id:string}>('SELECT status,event_id FROM webhook_deliveries WHERE subscription_id=$1',[item.id]);
    assert.deepEqual(queued.rows,[{status:'running',event_id:first.body.id}]);
    one.child.kill('SIGKILL');
    assert.deepEqual(await one.exited,[null,'SIGKILL']);

    const two = await replica('webhook-matrix-restarted');
    const reattempt = await until(() => receiver.requests[1], 'restart retried interrupted delivery');
    assert.equal(first.body.id,reattempt.body.id);
    reattempt.reply.writeHead(204).end();
    await until(async () => {
      const {rows:[job]} = await f.db.pool.query<{status:string;attempt_count:number}>(
        'SELECT status,attempt_count FROM webhook_deliveries WHERE event_id=$1',[first.body.id],
      );
      return job?.status === 'delivered' && job.attempt_count === 2 ? job : undefined;
    }, 'restart completed the stable delivery');

    t.mock.restoreAll();
    await f.app.get(WebhookWorker).onApplicationBootstrap();
    await response(await fetch(two.base+path,{
      method:'PATCH',
      headers:{cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'},
      body:JSON.stringify({title:'Подтверждение перевозки двумя репликами'}),
    }),200);
    const pending = await until(() => receiver.requests[2], 'two replicas picked up new work');
    await delay(500);
    assert.notEqual(pending.body.id, first.body.id);
    assert.equal(receiver.requests.length,3,'a running claim is never delivered by both replicas');
    pending.reply.writeHead(204).end();
    await until(async () => {
      const {rows:[job]} = await f.db.pool.query<{status:string;attempt_count:number}>(
        'SELECT status,attempt_count FROM webhook_deliveries WHERE event_id=$1',[pending.body.id],
      );
      return job?.status === 'delivered' && job.attempt_count === 1 ? job : undefined;
    }, 'both replicas agree on one finished attempt');
  } finally {
    for (const child of replicas) child.stop();
    await Promise.all([...replicas].map(child => child.exited));
  }
  await until(async () => {
    const {rowCount} = await f.db.pool.query(`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
      AND application_name LIKE 'webhook-matrix-%'`);
    return rowCount === 0 || undefined;
  }, 'all replica and observer sessions closed before the fixture drops the database');
});
