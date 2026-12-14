import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from 'pg';
import { issueFixture, response } from './issues-fixture';
import { createIssue, deliveries, subscribe, until, webhookReceiver, withWebhookEnv } from './fixtures/webhooks';

test('the webhook dispatcher batches unrelated administrator events before delivering a matching issue', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const receiver = await webhookReceiver(t, ({reply}) => { reply.writeHead(204).end(); });
  const subscription = await subscribe(f, receiver.url + '/stock', {events:['issue.created']});
  let claims = 0;
  let enrollmentQueries = 0;
  const query = Client.prototype.query;
  Client.prototype.query = function(this:Client, ...args:unknown[]) {
    const [sql, values] = args;
    if (typeof sql === 'string') {
      if (sql.includes('INSERT INTO outbox_claims') && Array.isArray(values) && values[0] === 'webhooks.enqueue') claims++;
      if (sql.includes('WITH anchor AS MATERIALIZED') && sql.includes('INSERT INTO webhook_delivery_dedup')) enrollmentQueries++;
    }
    return Reflect.apply(query, this, args);
  } as typeof query;
  t.after(() => { Client.prototype.query = query; });

  await f.db.transaction(async tx => {
    for (let index = 0; index < 355; index++) {
      tx.publish({type:'access-requests.invited',payload:{count:1}});
      tx.publish({type:'permissions.changed',payload:{projectId:f.main.id}});
    }
  });
  const issue = await createIssue(f, 'Передать накладную в центральный склад');
  const journal = await until(async () => {
    const rows = await deliveries(f, subscription.id);
    if (rows.some(row => row.status === 'delivered')) return rows;
  }, 'the issue event did not reach the delivery journal', 20_000);

  assert.deepEqual(journal.map(row => row.issue_ids), [[issue.id]]);
  assert.equal(receiver.requests.length, 1);
  t.diagnostic(JSON.stringify({claims, enrollmentQueries}));
  assert.ok(enrollmentQueries <= 2, `webhooks ran ${enrollmentQueries} individual enrollments`);
  assert.ok(claims <= 14, `webhooks took ${claims} claims for 710 unrelated events`);
});

test('project administrators create a signed webhook and receive only matching issue events with verifiable overlapping signatures', async t => {
  const f = await issueFixture(t);
  const requests: {body: string; signature: string}[] = [];
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({body: Buffer.concat(chunks).toString(), signature: String(req.headers['x-taskcup-signature'])});
      res.writeHead(204).end();
    });
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => { receiver.closeAllConnections(); return new Promise<void>(resolve => receiver.close(() => resolve())); });
  const previous = process.env.OUTBOUND_ALLOWLIST;
  t.after(() => {
    if (previous === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = previous;
  });
  process.env.OUTBOUND_ALLOWLIST = '';
  const addr = receiver.address();
  assert.ok(addr && typeof addr === 'object');
  const path = '/projects/' + f.main.id + '/webhooks';
  const input = {name: 'Логистика склада', url: 'http://127.0.0.1:' + addr.port, events: ['issue.created'], tql: 'labels IN (warehouse)'};
  await response(await f.request(f.viewer, path, 'POST', input), 403);
  await response(await f.request(f.admin, path, 'POST', input), 400);
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  await response(await f.request(f.admin, path, 'POST', {...input, events: ['session.revoked']}), 400);
  const {item, secret} = await response<{item: {id:string}; secret:string}>(await f.request(f.admin, path, 'POST', input), 201);
  assert.ok(secret.length >= 43);
  const list = await response(await f.request(f.admin, path), 200);
  assert.ok(!JSON.stringify(list).includes(secret));
  await response(await f.request(f.admin, path+'/invalid'), 400);
  await response(await f.request(f.admin, f.list, 'POST', {title:'Расчёт без отметки'}), 201);
  const issue = await response<{key:string}>(await f.request(f.admin, f.list, 'POST', {title:'Пересчитать остатки',labels:['warehouse']}), 201);
  const until = Date.now() + 5000;
  while (requests.length === 0 && Date.now() < until) await delay(25);
  assert.equal(requests.length, 1);
  const request = requests[0]!;
  const [, stamp, signature] = /^t=(\d+),v1=([\da-f]{64})$/.exec(request.signature) ?? [];
  assert.equal(signature, createHmac('sha256',secret).update(stamp + '.' + request.body).digest('hex'));
  const event = JSON.parse(request.body);
  assert.equal(event.version, 1);
  assert.equal(event.event, 'issue.created');
  assert.equal(event.actor.id, f.admin.id);
  assert.equal(event.objects[0].key, issue.key);
  await response(await f.request(f.admin, path+'/'+item.id), 200);
  const rotated = await response<{secret:string}>(await f.request(f.admin, path+'/'+item.id+'/rotate', 'POST', {overlapSeconds:60}), 201);
  assert.notEqual(rotated.secret, secret);
  await response(await f.request(f.admin, f.list, 'POST', {title:'Получить остатки',labels:['warehouse']}), 201);
  const next = Date.now() + 5000;
  while (requests.length < 2 && Date.now() < next) await delay(25);
  assert.equal(requests.length, 2);
  const spec = await response<{webhooks:{TaskcupEventV1:{post:{'x-signature-examples':{node:string; python:string}}}}}>(
    await f.request(f.admin,'/openapi.json'),200,
  );
  const {node, python} = spec.webhooks.TaskcupEventV1.post['x-signature-examples'];
  const {verify} = await import('data:text/javascript;base64,'+Buffer.from(node).toString('base64'));
  for (const verifierSecret of [secret, rotated.secret]) {
    const {body, signature} = requests[1]!;
    assert.equal(verify(Buffer.from(body), signature, verifierSecret), true);
    assert.equal(verify(Buffer.from(body+' '), signature, verifierSecret), false);
    const argumentsJson = JSON.stringify([body, signature, verifierSecret]);
    execFileSync('python3', ['-c', python +
      '\nimport json, sys\nbody, header, secret = json.loads(sys.stdin.read())\n' +
      'assert verify(body.encode(), header, secret)\nassert not verify((body+" ").encode(), header, secret)\n'], {input:argumentsJson});
  }
  await f.db.pool.query("UPDATE webhook_subscriptions SET previous_secret_until=now()-interval '1 second' WHERE id=$1",[item.id]);
  await response(await f.request(f.admin, f.list, 'POST', {title:'Проверить закрытие поставки',labels:['warehouse']}), 201);
  const after = Date.now()+5000;
  while (requests.length < 3 && Date.now() < after) await delay(25);
  assert.equal(requests.length, 3);
  assert.equal(verify(Buffer.from(requests[2]!.body),requests[2]!.signature,secret),false);
  assert.equal(verify(Buffer.from(requests[2]!.body),requests[2]!.signature,rotated.secret),true);
});

test('a prolonged delivery failure notifies only the owner and can be marked read', async t => {
  const f = await issueFixture(t);
  const server = createServer((req, res) => { req.resume(); res.writeHead(503).end('Попробуйте позже'); });
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  const allowlist = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (allowlist === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = allowlist;
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const path = '/projects/' + f.main.id + '/webhooks';
  const {item} = await response<{item:{id:string}}>(await f.request(f.admin,path,'POST',{
    name:'Резервный склад',url:'http://127.0.0.1:'+addr.port, events:['issue.created'],
  }),201);
  await f.db.pool.query("UPDATE webhook_subscriptions SET failure_since=now()-interval '4 days' WHERE id=$1",[item.id]);
  await response(await f.request(f.admin,f.list,'POST',{title:'Передать остатки'}),201);
  const state = await (async () => {
    const until = Date.now()+5000;
    for (;;) {
      const subscription = await response<{state:string;pauseReason:string}>(await f.request(f.admin,path+'/'+item.id),200);
      if (subscription.state !== 'active' || Date.now() >= until) return subscription;
      await delay(25);
    }
  })();
  assert.equal(state.state,'disabled');
  assert.equal(state.pauseReason,'continuous_failures');
  const list = '/notifications';
  type Notifications = {items:{id:string;webhook?:{id:string;name:string;reason:string}}[]};
  const notifications = await response<Notifications>(await f.request(f.admin,list),200);
  const notice = notifications.items.find(i => i.webhook?.id===item.id);
  assert.deepEqual(notice?.webhook, {id:item.id,name:'Резервный склад',reason:'continuous_failures',projectId:f.main.id});
  assert.ok(notice);
  assert.ok(!(await response<Notifications>(await f.request(f.member,list),200)).items.some(i => i.id===notice.id));
  assert.deepEqual(await response(await f.request(f.admin,list+'/unread-count'),200),{count:1});
  await response(await f.request(f.admin,list+'/'+notice.id+'/read','PATCH'),204);
  assert.deepEqual(await response(await f.request(f.admin,list+'/unread-count'),200),{count:0});
});

test('disabling a delegated service account pauses its idle project and system subscriptions', async t => {
  const f = await issueFixture(t);
  const allowlist = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (allowlist === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = allowlist;
  });
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const bot = await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Робот сверки поставок'}),201);
  const project = '/projects/'+f.main.id;
  const setup = {actorId:bot.id,name:'Только доступные проекты',url:'http://127.0.0.1:1/',events:['issue.created']};
  await response(await f.request(f.admin,project+'/webhooks','POST',setup),422);
  await response(await f.request(f.admin,project+'/members','POST',{userId:bot.id,role:'viewer'}),201);
  const routes: string[] = [];
  for (const path of [project+'/webhooks','/admin/webhooks']) {
    const {item} = await response<{item:{id:string}}>(await f.request(f.admin,path,'POST',setup),201);
    routes.push(path+'/'+item.id);
  }
  await response(await f.request(f.admin,'/service-accounts/'+bot.id,'PATCH',{active:false}),200);
  for (const path of routes) {
    const until = Date.now()+5000;
    for (;;) {
      const state = await response<{state:string;pauseReason:string}>(await f.request(f.admin,path),200);
      if (state.state==='paused' || Date.now()>=until) {
        assert.equal(state.state,'paused');
        assert.equal(state.pauseReason,'actor_access');
        break;
      }
      await delay(25);
    }
  }
  const count = await f.db.pool.query('SELECT 1 FROM webhook_deliveries');
  assert.equal(count.rowCount,0);
});

test('a project manager cannot redirect deliveries using another actor’s visibility', async t => {
  const f = await issueFixture(t);
  const allowlist = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (allowlist === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = allowlist;
  });
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query("UPDATE project_members SET role='admin' WHERE project_id=$1 AND user_id=$2",[f.main.id,f.member.id]);
  const bot = await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Учётка обмена статусами'}),201);
  const project = '/projects/'+f.main.id;
  await response(await f.request(f.admin,project+'/members','POST',{userId:bot.id,role:'viewer'}),201);
  const path = project+'/webhooks';
  const config = {name:'Сверка статусов',url:'http://127.0.0.1:1/primary',events:['issue.updated']};
  await response(await f.request(f.member,path,'POST',{...config,actorId:bot.id}),403);
  const botHook = await response<{item:{id:string}}>(await f.request(f.admin,path,'POST',{...config,actorId:bot.id}),201);
  await response(await f.request(f.member,path+'/'+botHook.item.id,'PATCH',{url:'http://127.0.0.1:1/replacement'}),403);
  await response(await f.request(f.member,path+'/'+botHook.item.id,'PATCH',{name:'Ночное обновление статусов'}),200);
  await response(await f.request(f.member,path+'/'+botHook.item.id,'PATCH',{excludeBody:true}),200);
  await response(await f.request(f.member,path+'/'+botHook.item.id,'PATCH',{excludeBody:false}),403);
  await response(await f.request(f.admin,path+'/'+botHook.item.id,'PATCH',{excludeBody:false}),200);
  const humanHook = await response<{item:{id:string}}>(await f.request(f.admin,path,'POST',config),201);
  const changed = await response<{ownerId:string;actorId:string}>(await f.request(f.member,path+'/'+humanHook.item.id,'PATCH',{
    url:'http://127.0.0.1:1/replacement',
  }),200);
  assert.equal(changed.ownerId,f.member.id);
  assert.equal(changed.actorId,f.member.id);
});
