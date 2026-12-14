import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { connect, createServer, type Socket } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ClusterMembership } from '../src/core/cluster';
import { Database, EventBus } from '../src/core/database';
import { SchedulerLeadership } from '../src/core/scheduler-leadership';
import { createTestServer } from './harness';

test('eight concurrent fenced writers keep the default scheduler lease for two TTLs', async t => {
  const f = await createTestServer();
  t.after(f.close);
  const ttl = 45_000;
  const oldTtl = process.env.TASKCUP_SCHEDULER_LEASE_MS;
  process.env.TASKCUP_SCHEDULER_LEASE_MS = String(ttl);
  const leader = new SchedulerLeadership({id:randomUUID()});
  if (oldTtl === undefined) delete process.env.TASKCUP_SCHEDULER_LEASE_MS;
  else process.env.TASKCUP_SCHEDULER_LEASE_MS = oldTtl;
  t.after(() => leader.onApplicationShutdown());
  const name = 'steady-fenced-writes';
  const stop = new AbortController();
  await f.db.pool.query('CREATE TABLE scheduler_writes (worker int, sequence int, PRIMARY KEY(worker,sequence))');
  const result = await leader.tryRun(name,stop.signal,async signal => {
    const until = performance.now()+2*ttl;
    const failures = new Set<string>();
    let commits = 0;
    let rejected = 0;
    await Promise.all(Array.from({length:8},async (_,worker) => {
      await delay(worker*38);
      for (let sequence=0; performance.now()<until && !signal.aborted; sequence++) {
        try {
          await f.db.transaction(async ({client}) => {
            await client.query('SELECT pg_sleep(0.3)');
            await client.query('INSERT INTO scheduler_writes VALUES ($1,$2)',[worker,sequence]);
          });
          commits++;
        } catch (error) {
          failures.add(String(error));
          rejected++;
          await delay(20);
        }
      }
    }));
    console.log('fenced scheduler work:',{ttl,workers:8,commits,rejected,failures:[...failures],lost:signal.aborted});
    assert.equal(signal.aborted,false,'healthy leader lost its lease');
    assert.equal(rejected,0,'healthy leader rejected fenced writes');
    const {rows:[row]} = await f.db.pool.query(`SELECT count(*)::integer AS writes,
      count(DISTINCT worker)::integer AS workers FROM scheduler_writes`);
    assert.deepEqual(row,{writes:commits,workers:8});
    return true;
  });
  assert.equal(result,true);
  const {rows:[lease]} = await f.db.pool.query(`SELECT generation,expires_at>clock_timestamp() AS valid
    FROM scheduler_leases WHERE name=$1`,[name]);
  assert.deepEqual(lease,{generation:'1',valid:true});
});

test('a silent network partition allows takeover and fences the former leader after reconnection', async t => {
  const f = await createTestServer();
  t.after(f.close);
  const oldTtl = process.env.TASKCUP_SCHEDULER_LEASE_MS;
  process.env.TASKCUP_SCHEDULER_LEASE_MS = '4500';
  t.after(() => {
    if (oldTtl === undefined) delete process.env.TASKCUP_SCHEDULER_LEASE_MS;
    else process.env.TASKCUP_SCHEDULER_LEASE_MS = oldTtl;
  });
  const direct = new URL(process.env.DATABASE_URL!);
  let blackhole = false;
  const sockets = new Set<Socket>();
  const upstreams = new Set<Socket>();
  const proxy = createServer(client => {
    const upstream = connect(Number(direct.port || 5432),direct.hostname);
    upstreams.add(upstream);
    upstream.once('close',()=>upstreams.delete(upstream));
    for (const socket of [client,upstream]) {
      sockets.add(socket);
      socket.on('error',() => undefined).on('close',() => {
        sockets.delete(socket);
        // During the partition a local disconnect must not send FIN upstream.
        if (!blackhole) (socket===client ? upstream : client).destroy();
      });
    }
    client.on('data',data => { if (!blackhole) upstream.write(data); });
    upstream.on('data',data => { if (!blackhole) client.write(data); });
  });
  await new Promise<void>(resolve => proxy.listen(0,'127.0.0.1',resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    proxy.close();
  });
  const address = proxy.address();
  assert.ok(address && typeof address!=='string');
  const viaProxy = new URL(direct);
  viaProxy.hostname = '127.0.0.1';
  viaProxy.port = String(address.port);
  const node = f.app.get(ClusterMembership);
  process.env.DATABASE_URL = viaProxy.href;
  const first = new SchedulerLeadership(node);
  const isolatedDb = new Database(new EventBus());
  process.env.DATABASE_URL = direct.href;
  const survivorId = randomUUID();
  const second = new SchedulerLeadership({id:survivorId});
  const stop = new AbortController();
  t.after(async () => {
    stop.abort();
    await Promise.all([first.onApplicationShutdown(),second.onApplicationShutdown(),isolatedDb.onApplicationShutdown()]);
  });

  // Use an isolated scheduler name so the fixture's own mail and Git workers
  // can continue polling while exercising the same leadership code.
  const name = 'partition-probe';
  await f.db.pool.query('CREATE TABLE partition_result (message text NOT NULL)');
  const write = () => f.db.transaction(async ({client}) => {
    await client.query("INSERT INTO partition_result VALUES ('Рейс принят')");
  });
  let enter!:()=>void;
  let resume!:()=>void;
  const entered = new Promise<void>(resolve=>{ enter = resolve; });
  const paused = new Promise<void>(resolve=>{ resume = resolve; });
  const old = first.tryRun(name,stop.signal,async () => {
    await assert.rejects(isolatedDb.transaction(async ({client}) => {
      await client.query("SET LOCAL application_name='partition-writer'");
      await client.query("INSERT INTO partition_result VALUES ('Незавершённая запись')");
      enter();
      await paused;
    }),/timed out/i);
    await write();
  }).then(() => null,(error:unknown) => error);
  try {
    await Promise.race([entered,old.then(error=>{ throw Error('Leader did not start',{cause:error}); })]);
    const original = [...upstreams][0];
    assert.ok(original);
    blackhole = true;
    const started = performance.now();
    let completed = false;
    while (!completed && performance.now()-started < 12_000) {
      completed = await second.tryRun(name,stop.signal,async () => { await write(); return true; }).catch((error:unknown) => {
        // A takeover can wait for the former leader's fenced transaction to time out on PostgreSQL.
        assert.equal((error as {code?:string}).code,'57014');
        return false;
      }) ?? false;
      if (!completed) await delay(200);
    }
    console.log('scheduler takeover ms:',Math.round(performance.now()-started));
    assert.ok(completed,'a silent partition must allow takeover without releasing the former scheduler session');
    assert.ok(upstreams.has(original),'the proxy kept the original upstream TCP session open');
    const {rowCount:openWriters} = await f.db.pool.query(`SELECT 1 FROM pg_stat_activity
      WHERE datname=current_database() AND application_name='partition-writer' AND xact_start IS NOT NULL`);
    assert.equal(openWriters,0,'takeover must wait for the old generation to release its fenced write');
    const {rows:[owner]} = await f.db.pool.query('SELECT node_id,generation FROM scheduler_leases WHERE name=$1',[name]);
    assert.deepEqual(owner,{node_id:survivorId,generation:'2'});
  } finally {
    blackhole = false;
    resume();
    await old;
  }
  assert.match(String(await old),/scheduler lease expired/i);
  assert.deepEqual((await f.db.pool.query('SELECT message FROM partition_result')).rows,[{message:'Рейс принят'}]);
});

test('a fenced transaction rejects a superseded generation before the old local timer notices', async t => {
  const f = await createTestServer();
  t.after(f.close);
  const leader = f.app.get(SchedulerLeadership);
  const name = 'generation-probe';
  const stop = new AbortController();
  await assert.rejects(leader.tryRun(name,stop.signal,async signal => {
    await f.db.pool.query('UPDATE scheduler_leases SET generation=generation+1 WHERE name=$1',[name]);
    assert.equal(signal.aborted,false);
    await f.db.transaction(async ({client}) => {
      await client.query('CREATE TABLE an_old_leader_wrote (id int)');
    });
  }),/Scheduler lease expired/);
  assert.equal((await f.db.pool.query("SELECT to_regclass('an_old_leader_wrote') AS name")).rows[0]?.name,null);
});
