import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Database, EventBus } from '../src/core/database';
import { expiredSchedulerLease, schedulerFence } from '../src/core/scheduler-fence';
import { SchedulerLeadership } from '../src/core/scheduler-leadership';
import { partitionProxy } from './fixtures/partition-proxy';
import { createTestServer } from './harness';

const ttl = 4500;
const scheduler = 'outage-probe';

function node(url:URL, sharedDb?:Database) {
  const previousUrl = process.env.DATABASE_URL;
  const previousTtl = process.env.TASKCUP_SCHEDULER_LEASE_MS;
  process.env.DATABASE_URL = url.href;
  process.env.TASKCUP_SCHEDULER_LEASE_MS = String(ttl);
  try {
    const id = randomUUID();
    const leadership = new SchedulerLeadership({id});
    const db = sharedDb ?? new Database(new EventBus());
    return {
      id, leadership, db,
      async close() {
        await leadership.onApplicationShutdown();
        if (!sharedDb) await db.onApplicationShutdown();
      },
    };
  } finally {
    if (previousUrl===undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    if (previousTtl===undefined) delete process.env.TASKCUP_SCHEDULER_LEASE_MS;
    else process.env.TASKCUP_SCHEDULER_LEASE_MS = previousTtl;
  }
}

type Node = ReturnType<typeof node>;

async function prepare(db:Database) {
  await db.pool.query(`CREATE TABLE outage_writes (
    node_id uuid NOT NULL, generation bigint NOT NULL, current_generation bigint NOT NULL,
    current_node_id uuid NOT NULL, wrote_at timestamptz NOT NULL DEFAULT clock_timestamp()
  )`);
}

async function write(worker:Node, duration:number) {
  await worker.db.transaction(async ({client}) => {
    const fence = schedulerFence.getStore();
    assert.ok(fence);
    await client.query('SELECT pg_sleep($1)',[duration/1000]);
    // Sample ownership inside the same statement that records the write.
    const result = await client.query(`INSERT INTO outage_writes (node_id,generation,current_generation,current_node_id)
      SELECT $1,$2,generation,node_id FROM scheduler_leases WHERE name=$3`,[worker.id,fence.generation,scheduler]);
    assert.equal(result.rowCount,1);
  });
}

async function run(worker:Node, stop:AbortSignal, concurrency:number, duration:number, errors:Map<string,number>) {
  const record = (error:unknown) => {
    const message = String(error);
    errors.set(message,(errors.get(message) ?? 0)+1);
  };
  while (!stop.aborted) {
    await worker.leadership.tryRun(scheduler,stop,async signal => {
      await Promise.all(Array.from({length:concurrency},async (_,i) => {
        await delay(i*37);
        while (!signal.aborted) {
          try { await write(worker,duration); }
          catch (error) { record(error); await delay(50); }
        }
      }));
    }).catch(record);
    if (!stop.aborted) await delay(100);
  }
}

async function waitFor(condition:()=>Promise<boolean>, failure:string, timeout:number) {
  const deadline = performance.now()+timeout;
  while (performance.now()<deadline) {
    if (await condition()) return;
    await delay(100);
  }
  assert.fail(failure);
}

async function wrote(db:Database, id:string, generation:string) {
  const {rowCount} = await db.pool.query('SELECT 1 FROM outage_writes WHERE node_id=$1 AND generation=$2 LIMIT 1',[id,generation]);
  return !!rowCount;
}

async function verifyGenerations(db:Database) {
  const {rows:[result]} = await db.pool.query(`WITH generations AS (
    SELECT generation,count(DISTINCT node_id) AS owners,min(wrote_at) AS first,max(wrote_at) AS last
    FROM outage_writes GROUP BY generation
  ), intervals AS (
    SELECT *,lag(last) OVER (ORDER BY generation) AS previous_last FROM generations
  ) SELECT (SELECT count(*)::int FROM outage_writes WHERE
      generation<>current_generation OR node_id<>current_node_id) AS stale,
    count(*) FILTER (WHERE owners<>1 OR previous_last>=first)::int AS overlapping,
    count(*)::int AS generations FROM intervals`);
  assert.deepEqual(result,{stale:0,overlapping:0,generations:2});
}

test('renewal-only partition takes over while the former leader still has a working database channel', async t => {
  const fixture = await createTestServer();
  t.after(fixture.close);
  const db = fixture.db;
  await prepare(db);
  const direct = new URL(process.env.DATABASE_URL!);
  const proxy = await partitionProxy(direct);
  const first = node(proxy.url,db);
  const second = node(direct,db);
  const stop = new AbortController();
  const errors = new Map<string,number>();
  const loops = [run(first,stop.signal,6,400,errors)];
  try {
    await waitFor(() => wrote(db,first.id,'1'),'first node did not start work',10_000);
    loops.push(run(second,stop.signal,2,100,errors));
    let oldSignal:AbortSignal | undefined;
    let resume!:()=>void;
    const waiting = new Promise<void>(resolve => { resume = resolve; });
    const formerLeader = first.leadership.tryRun(scheduler,stop.signal,async signal => {
      oldSignal = signal;
      await waiting;
      await assert.rejects(write(first,0),error => error===expiredSchedulerLease);
    });
    loops.push(formerLeader.then(() => undefined));
    try {
      proxy.freeze();
      const frozenAt = performance.now();
      await waitFor(() => wrote(db,second.id,'2'),'second node did not take over after renewal partition',ttl+8000);
      assert.equal((await db.pool.query('SELECT 1')).rowCount,1);
      console.log('renewal-only partition takeover ms:',Math.round(performance.now()-frozenAt));
      proxy.thaw();
      await waitFor(async () => oldSignal?.aborted===true,'former leader did not observe the lost lease',10_000);
    } finally {
      resume();
    }
    await formerLeader;
  } finally {
    proxy.thaw();
    stop.abort();
    await Promise.allSettled(loops);
    await Promise.all([first.close(),second.close()]);
    await proxy.close();
  }
  console.log('renewal-only partition rejections:',[...errors]);
  await verifyGenerations(db);
});

test('both nodes recover after a database outage beyond the scheduler TTL with a single new generation', async t => {
  const fixture = await createTestServer();
  t.after(fixture.close);
  const db = fixture.db;
  await prepare(db);
  const direct = new URL(process.env.DATABASE_URL!);
  const [a,b] = await Promise.all([partitionProxy(direct),partitionProxy(direct)]);
  const first = node(a.url);
  const second = node(b.url);
  const stop = new AbortController();
  const errors = new Map<string,number>();
  const loops = [run(first,stop.signal,4,300,errors)];
  try {
    await waitFor(() => wrote(db,first.id,'1'),'first node did not start work',10_000);
    loops.push(run(second,stop.signal,4,300,errors));
    a.freeze();
    b.freeze();
    await delay(ttl+8000);
    const {rows:[lease]} = await db.pool.query(`SELECT generation,expires_at<=clock_timestamp() AS expired
      FROM scheduler_leases WHERE name=$1`,[scheduler]);
    assert.deepEqual(lease,{generation:'1',expired:true});
    a.thaw();
    b.thaw();
    const restoredAt = performance.now();
    await waitFor(async () => await wrote(db,first.id,'2') || await wrote(db,second.id,'2'),
      'neither node resumed work after the database returned',15_000);
    console.log('database outage recovery ms:',Math.round(performance.now()-restoredAt));
  } finally {
    a.thaw();
    b.thaw();
    stop.abort();
    await Promise.all(loops);
    await Promise.all([first.close(),second.close()]);
    await Promise.all([a.close(),b.close()]);
  }
  console.log('full database outage rejections:',[...errors]);
  await verifyGenerations(db);
});

// A GC pause, SIGSTOP or VM freeze stops the renewal timer without aborting the local signal.
function stallRenewal(leadership:SchedulerLeadership) {
  const {leases} = leadership as unknown as {leases:Map<string,{timer?:NodeJS.Timeout}>};
  const lease = leases.get(scheduler);
  assert.ok(lease,'the stalled node holds the lease');
  clearTimeout(lease.timer);
}

test('a stalled leader cannot write under its superseded generation after a database outage beyond the TTL', async t => {
  const fixture = await createTestServer();
  t.after(fixture.close);
  const db = fixture.db;
  await prepare(db);
  const direct = new URL(process.env.DATABASE_URL!);
  const [a,b] = await Promise.all([partitionProxy(direct),partitionProxy(direct)]);
  const first = node(a.url);
  const second = node(b.url);
  const stop = new AbortController();
  const errors = new Map<string,number>();
  let entered!:()=>void;
  let resume!:()=>void;
  const inside = new Promise<void>(resolve => { entered = resolve; });
  const resumed = new Promise<void>(resolve => { resume = resolve; });
  let localAborted:boolean | undefined;
  let outcome:unknown = 'not run';
  const stalled = first.leadership.tryRun(scheduler,stop.signal,async signal => {
    await write(first,0);
    entered();
    await resumed;
    localAborted = signal.aborted;
    outcome = await write(first,0).then(() => 'wrote',(error:unknown) => error);
  });
  const loops:Promise<unknown>[] = [stalled];
  try {
    await inside;
    stallRenewal(first.leadership);
    a.freeze();
    b.freeze();
    await delay(ttl+3000);
    a.thaw();
    b.thaw();
    loops.push(run(second,stop.signal,1,50,errors));
    await waitFor(() => wrote(db,second.id,'2'),'second node did not take over after the outage',15_000);
  } finally {
    a.thaw();
    b.thaw();
    resume();
    await stalled.catch(() => undefined);
    stop.abort();
    await Promise.allSettled(loops);
    await Promise.all([first.close(),second.close()]);
    await Promise.all([a.close(),b.close()]);
  }
  console.log('stalled leader rejections:',[...errors]);
  assert.equal(localAborted,false,'the stalled leader must reach the database fence with a live local signal');
  assert.equal(outcome,expiredSchedulerLease);
  await verifyGenerations(db);
});
