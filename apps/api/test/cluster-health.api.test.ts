import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Database, EventBus } from '../src/core';
import { ClusterMembership } from '../src/core/cluster';
import { issueFixture, rejected, response } from './issues-fixture';
import { partitionProxy } from './fixtures/partition-proxy';
import { until, withWebhookEnv } from './fixtures/webhooks';

test('A stuck outbox fails readiness and the worker watchdog while HTTP liveness keeps responding', async t => {
  withWebhookEnv(t,{OUTBOX_HANDLER_TIMEOUT_MS:'400',TASKCUP_OUTBOX_LIVENESS_GRACE_MS:'1200'});
  const f = await issueFixture(t);
  const events = f.app.get(EventBus);
  const worker = f.app.get(ClusterMembership);
  let enter!:()=>void;
  let resume!:()=>void;
  const entered = new Promise<void>(resolve=>{ enter = resolve; });
  const stalled = new Promise<void>(resolve=>{ resume = resolve; });
  const unsubscribe = events.subscribe(async event => {
    if (event.type!=='issue.created') return;
    enter();
    await stalled;
  },{name:'cluster.health.stuck',mode:'durable'});
  try {
    await delay(200);
    await response(await f.request(f.admin,f.list,'POST',{title:'Обработка фонового события остановилась'}),201);
    await Promise.race([entered,delay(4000,undefined,{ref:false}).then(()=>{ throw Error('Handler did not start'); })]);
    await response(await fetch(f.base+'/health/live'),200);
    await until(()=>!events.isHealthy() || undefined,'outbox detects its stuck handler');
    await rejected(await fetch(f.base+'/health/ready'),503,'SERVICE_UNAVAILABLE');
    await response(await fetch(f.base+'/health/live'),200);
    await delay(1300);
    assert.equal(worker.isLive(),false);
    await rejected(await fetch(f.base+'/health/ready'),503,'SERVICE_UNAVAILABLE');
    await response(await fetch(f.base+'/health/live'),200);
  } finally {
    resume();
    unsubscribe();
  }
  await until(()=>events.isHealthy() || undefined,'the handler returns');
  assert.equal(worker.isLive(),true);
  await response(await fetch(f.base+'/health/live'),200);
});

test('readiness survives a single slow PostgreSQL response and recovers a missing heartbeat', async t => {
  const f = await issueFixture(t);
  const blocker = await f.db.pool.connect();
  await blocker.query('BEGIN');
  try {
    await blocker.query('LOCK TABLE cluster_nodes IN ACCESS EXCLUSIVE MODE');
    const readiness = fetch(f.base+'/health/ready');
    await delay(1700);
    await blocker.query('COMMIT');
    await response(await readiness,200);
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE cluster_nodes IN ACCESS EXCLUSIVE MODE');
    // This time PostgreSQL's probe statement timeout fires while the table is locked.
    await response(await fetch(f.base+'/health/ready'),200);
    await blocker.query('COMMIT');
  } finally {
    blocker.release(true);
  }
  await f.db.pool.query('DELETE FROM cluster_nodes');
  await rejected(await fetch(f.base+'/health/ready'),503,'SERVICE_UNAVAILABLE');
  await until(async()=>{
    const reply = await fetch(f.base+'/health/ready');
    await reply.body?.cancel();
    return reply.ok || undefined;
  },'readiness returns after the next heartbeat',8000);
});

test('overlapping probes waiting for a connection keep a recently ready replica available', async t => {
  const f = await issueFixture(t);
  await response(await fetch(f.base+'/health/ready'),200);
  const blocker = await f.db.pool.connect();
  await blocker.query('BEGIN');
  try {
    await blocker.query('LOCK TABLE cluster_nodes IN ACCESS EXCLUSIVE MODE');
    const probes = Array.from({length:5},()=>fetch(f.base+'/health/ready'));
    await delay(1700);
    await blocker.query('COMMIT');
    assert.deepEqual((await Promise.all(probes)).map(reply=>reply.status),[200,200,200,200,200]);
  } finally {
    blocker.release(true);
  }
});

test('a frozen PostgreSQL keeps a recently ready replica available only within the grace period', async t => {
  const f = await issueFixture(t);
  const {connectionString} = f.db.pool.options;
  assert.ok(connectionString);
  const proxy = await partitionProxy(new URL(connectionString));
  const member = new ClusterMembership(
    {pool:{options:{...f.db.pool.options,connectionString:proxy.url.href}}} as unknown as Database, f.app.get(EventBus),
  );
  const ready = () => member.readiness().then(()=>true,()=>false);
  try {
    await member.onApplicationBootstrap();
    assert.equal(await ready(),true);
    proxy.freeze();
    // The first probe takes the open connection, the second opens a new one and the rest wait for a slot.
    const probes:Promise<boolean>[] = [];
    for (let i=0; i<4; i++) {
      probes.push(ready());
      await delay(50);
    }
    await delay(1700);
    proxy.thaw();
    assert.deepEqual(await Promise.all(probes),[true,true,true,true]);
    assert.equal(await ready(),true);
    proxy.freeze();
    await delay(5200);
    assert.equal(await ready(),false);
    proxy.thaw();
    await until(async()=>await ready() || undefined,'readiness returns with PostgreSQL',8000);
  } finally {
    proxy.thaw();
    await member.onModuleDestroy();
    await proxy.close();
  }
});
