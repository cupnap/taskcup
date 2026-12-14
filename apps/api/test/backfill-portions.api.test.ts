import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {Backfills,registerBackfill} from '../src/core/backfills';
import {DiagnosticTelemetry} from '../src/core/diagnostics/telemetry';
import {createTestServer} from './harness';

async function manualBackfillWorker() {
  const app = await createApp();
  await app.get(Backfills).onModuleDestroy();
  return app;
}

for (const locksIssues of [true,false] as const) {
  test('backfill portion shrinks then recovers after a ' + (locksIssues ? 'transaction' : 'statement') + ' timeout',async t=>{
    const name = 'test.adaptive.' + randomUUID();
    const sizes:number[] = [];
    registerBackfill({
      name,touches:[],...(locksIssues ? {locksIssues} : {}),portion:8,
      async fill(client,_after,size) {
        sizes.push(size);
        if (sizes.length===1) await client.query(locksIssues
          ? "DO $$ BEGIN RAISE SQLSTATE '25P04'; END $$"
          : "DO $$ BEGIN RAISE SQLSTATE '57014'; END $$");
        return {lastId:randomUUID(),count:size};
      },
    });
    const server = await createTestServer(manualBackfillWorker);
    t.after(() => server.close());
    await server.db.pool.query('INSERT INTO core_backfills(name) VALUES($1)',[name]);
    const worker = server.app.get(Backfills);
    for (let attempt=0;attempt<5;attempt++) await worker.step();
    assert.deepEqual(sizes,[8,4,4,4,8]);
  });
}

test('a repeatedly timing-out minimum portion yields to other jobs and resumes its cursor later',async t=>{
  const names = ['test.blocked','test.ready'];
  const first = randomUUID();
  const last = randomUUID();
  const sizes:number[] = [];
  let blocked = true;
  registerBackfill({
    name:names[0]!,touches:[],portion:4,
    async fill(client,after,size) {
      sizes.push(size);
      assert.equal(after,first);
      if (blocked) await client.query("DO $$ BEGIN RAISE SQLSTATE '57014'; END $$");
      return {lastId:last,count:0};
    },
  });
  registerBackfill({name:names[1]!,touches:[],fill:() => Promise.resolve({lastId:null,count:0})});
  const server = await createTestServer(manualBackfillWorker);
  t.after(() => server.close());
  const pool = server.db.pool;
  await pool.query('INSERT INTO core_backfills(name,last_id) VALUES($1,$3),($2,NULL)',[...names,first]);
  const worker = server.app.get(Backfills);
  for (let attempt=0;attempt<3;attempt++) await worker.step();
  assert.deepEqual(sizes,[4,2,1]);
  const {rows:[deferred]} = await pool.query(`SELECT last_id,completed_at,schema_retry_at>'-infinity' AS deferred
    FROM core_backfills WHERE name=$1`,[names[0]]);
  assert.deepEqual(deferred,{last_id:first,completed_at:null,deferred:true});
  const logs = server.app.get(DiagnosticTelemetry).recentLogs();
  assert.ok(logs.some(log=>String(log.event)==='backfill_portion_deferred' && 'job' in log && log.job===names[0]));
  // Hold the scheduled retry while explicitly exercising the next job.
  await pool.query("UPDATE core_backfills SET schema_retry_at='infinity' WHERE name=$1",[names[0]]);
  assert.equal(await new Backfills(server.db).step(),true);
  const done = async (name:string) => (await pool.query(
    'SELECT FROM core_backfills WHERE name=$1 AND completed_at IS NOT NULL',[name])).rowCount;
  assert.equal(await done(names[1]!),1);
  assert.equal(await done(names[0]!),0);
  blocked = false;
  await pool.query("UPDATE core_backfills SET schema_retry_at='-infinity' WHERE name=$1",[names[0]]);
  assert.equal(await worker.step(),true);
  assert.equal(await done(names[0]!),1);
  assert.equal((await pool.query('SELECT last_id FROM core_backfills WHERE name=$1',[names[0]])).rows[0]!.last_id,last);
});

test('the composite backfill cursor is installed before the comment migrations',async t=>{
  let column: string | undefined;
  const server = await createTestServer(async ()=>{
    const legacy = new Pool({connectionString:process.env.DATABASE_URL});
    const {rows:[row]} = await legacy.query<{attname:string}>(`SELECT attname FROM pg_attribute
      WHERE attrelid='core_backfills'::regclass AND attname='last_sub_id' AND NOT attisdropped`).finally(() => legacy.end());
    column = row?.attname;
    return manualBackfillWorker();
  },undefined,'2300');
  t.after(() => server.close());
  assert.equal(column,'last_sub_id');
});

test('a portion that fails with a non-timeout error yields the queue to the next job and keeps its cursor',async t=>{
  const names = ['test.broken.' + randomUUID(),'test.zready.' + randomUUID()];
  const first = randomUUID();
  const last = randomUUID();
  let broken = true;
  registerBackfill({
    name:names[0]!,touches:[],portion:4,
    async fill(client,after) {
      assert.equal(after,first);
      if (broken) await client.query("SELECT 1/0");
      return {lastId:last,count:0};
    },
  });
  const filled:string[] = [];
  registerBackfill({name:names[1]!,touches:[],fill:async () => {
    filled.push(names[1]!);
    return {lastId:null,count:0};
  }});
  const server = await createTestServer(manualBackfillWorker);
  t.after(() => server.close());
  const pool = server.db.pool;
  await pool.query('INSERT INTO core_backfills(name,last_id) VALUES($1,$3),($2,NULL)',[...names,first]);
  const worker = server.app.get(Backfills);
  for (let attempt=0;attempt<3;attempt++) await worker.step().catch(() => undefined);
  const done = async (name:string) => (await pool.query(
    'SELECT FROM core_backfills WHERE name=$1 AND completed_at IS NOT NULL',[name])).rowCount;
  assert.deepEqual(filled,[names[1]]);
  assert.equal(await done(names[1]!),1);
  const {rows:[deferred]} = await pool.query(`SELECT last_id,completed_at,schema_retry_at>now() AS deferred
    FROM core_backfills WHERE name=$1`,[names[0]]);
  assert.deepEqual(deferred,{last_id:first,completed_at:null,deferred:true});
  const logs = server.app.get(DiagnosticTelemetry).recentLogs();
  assert.ok(logs.some(log=>String(log.event)==='backfill_portion_failed' && 'job' in log && log.job===names[0] &&
    log.sqlState==='22012'));
  broken = false;
  await pool.query("UPDATE core_backfills SET schema_retry_at='-infinity' WHERE name=$1",[names[0]]);
  assert.equal(await worker.step(),true);
  assert.equal(await done(names[0]!),1);
  assert.equal((await pool.query('SELECT last_id FROM core_backfills WHERE name=$1',[names[0]])).rows[0]!.last_id,last);
});
