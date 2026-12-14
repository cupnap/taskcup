import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import type {PoolClient} from 'pg';
import {claimMailDelivery, mailDeliveryClaimSql, mailRefreshPortion, mailWakeSql} from '../src/modules/mail/delivery-claims';
import {settleMailHeads} from './fixtures/mail-heads';
import {mailFixture} from './fixtures/mail-test';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

type Fixture = Awaited<ReturnType<typeof mailFixture>>;
const tables = ['mail_delivery','mail_delivery_queue_heads','mail_delivery_workers','users'] as const;
const p95 = (samples:number[]) => [...samples].sort((a,b)=>a-b)[Math.ceil(samples.length*0.95)-1]!;
type Explain = {'QUERY PLAN': [{'Execution Time': number}]};

async function indexScans(client:PoolClient) {
  await client.query('SELECT pg_stat_force_next_flush()');
  const {rows} = await client.query<{name:string;scans:string}>(`SELECT indexrelname AS name,idx_scan::text AS scans
    FROM pg_stat_user_indexes WHERE relname IN ('mail_delivery','mail_delivery_queue_heads') ORDER BY indexrelname`);
  return rows.map(({name,scans})=>name+'='+scans).join(', ');
}

async function explained(client:PoolClient, sql:string, values:unknown[]) {
  const {rows:[plan]} = await client.query<Explain>('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+sql,values);
  return plan!['QUERY PLAN'][0]['Execution Time'];
}

// A claim is the wake of due heads plus the claim statement: both run under the cluster-wide SMTP admission lock.
const parts = {wake:[] as number[], claim:[] as number[]};
async function measuredClaim(client:PoolClient) {
  const wake = await explained(client,mailWakeSql,[mailRefreshPortion]);
  const claim = await explained(client,mailDeliveryClaimSql,[2,null,[]]);
  parts.wake.push(wake);
  parts.claim.push(claim);
  return wake+claim;
}

// Which statement a slow sample spent its time in, for the samples since the last call.
function split() {
  const line = `wake p95 ${p95(parts.wake).toFixed(3)} max ${Math.max(...parts.wake).toFixed(3)}, `+
    `claim p95 ${p95(parts.claim).toFixed(3)} max ${Math.max(...parts.claim).toFixed(3)} ms`;
  parts.wake.length = 0;
  parts.claim.length = 0;
  return line;
}

async function planOnBudgetMiss(sample:TestContext, client:PoolClient, server:number) {
  if (server<=2) return;
  await client.query('BEGIN');
  try {
    const {rows} = await client.query<{'QUERY PLAN':string}>('EXPLAIN (ANALYZE, BUFFERS) '+mailDeliveryClaimSql,[2,null,[]]);
    sample.diagnostic(rows.map(row=>row['QUERY PLAN']).join('\n'));
  } finally { await client.query('ROLLBACK'); }
}

async function people(f:Fixture, prefix:string, count:number) {
  const {rows} = await f.db.pool.query<{id:string}>(`INSERT INTO users(email,name,language,time_zone)
    SELECT $1||'-'||n||'-'||gen_random_uuid()||'@taskcup.test','Получатель '||$1||' '||n,
      CASE WHEN n%4=0 THEN 'en' ELSE 'ru' END,(ARRAY['Europe/Athens','Asia/Yekaterinburg','America/Chicago'])[1+n%3]
    FROM generate_series(1,$2) n RETURNING id`,[prefix,count]);
  return rows.map(({id})=>id);
}

// Owners that are not due: tomorrow's daily digests, retries after an SMTP failure and grouped
// notifications held for the grouping window, next to owners whose queue is empty.
async function seedWaitingOwners(f:Fixture, count:number) {
  const digests = await people(f,'digest',count/2);
  await f.db.pool.query(`INSERT INTO mail_delivery(user_id,digest,group_key,available_at)
    SELECT id,true,id::text||':daily:tomorrow',(date_trunc('day',now() AT TIME ZONE 'Europe/Athens')+interval '1 day 8 hours') AT TIME ZONE 'Europe/Athens'
    FROM unnest($1::uuid[]) id`,[digests]);
  const retries = await people(f,'retry',count/2);
  await f.db.pool.query(`INSERT INTO mail_delivery(user_id,test_to,state,attempts,last_error,available_at)
    SELECT id,'archive-'||n||'@taskcup.test',CASE WHEN n%5=0 THEN 'queued' ELSE 'retry' END,CASE WHEN n%5=0 THEN 0 ELSE 1+n%3 END,
      CASE WHEN n%5=0 THEN NULL ELSE 'SMTP_UNAVAILABLE' END,
      now()+CASE WHEN n%5=0 THEN interval '2 minutes' ELSE (5+n%20)*interval '1 minute' END
    FROM unnest($1::uuid[]) WITH ORDINALITY r(id,n)`,[retries]);
  const finished = await people(f,'finished',count/10);
  await f.db.pool.query(`INSERT INTO mail_delivery(user_id,test_to,available_at)
    SELECT id,'done@taskcup.test',now()-interval '1 hour' FROM unnest($1::uuid[]) id`,[finished]);
  await f.db.pool.query(`UPDATE mail_delivery SET state='sent',completed_at=now()
    WHERE user_id=ANY($1::uuid[])`,[finished]);
  await settleMailHeads(f.db.pool);
}

for (const mode of perfStatsModes()) {
  test('claim stays within 2 ms p95 next to 10k and 50k owners whose heads are due later ('+mode+')',async t => {
    for (let run=1;run<=3;run++) await t.test('sample '+run,async sample => {
      const f = await mailFixture(sample);
      const {pool} = f.db;
      const issue = await f.issue('Проверить документы на контейнер');
      await disablePerfAutoAnalyze(pool,tables);
      const client = await pool.connect();
      const times = [];
      const pending = 60;
      try {
        for (const [owners,added] of [[0,0],[10_000,10_000],[50_000,40_000]] as const) {
          if (added) await seedWaitingOwners(f,added);
          const {rows:[future]} = await pool.query<{n:number}>(
            'SELECT count(*)::int AS n FROM mail_delivery_queue_heads WHERE NOT due AND ready_at>now()');
          assert.ok(future!.n>=owners,'waiting owners were not recorded as future heads');
          await pool.query(`INSERT INTO mail_delivery(user_id,issue_id,items,available_at)
            SELECT $1,$2,jsonb_build_array(jsonb_build_object('kind','updated','fields',ARRAY['title'],'issueId',$2::uuid,
              'projectId',$3::uuid,'actorId',$4::uuid,'at',now())),now()-interval '1 second' FROM generate_series(1,$5)`,
          [f.member.id,issue.id,f.main.id,f.admin.id,2*pending]);
          await analyzePerfTables(pool,mode,tables);
          const elapsed = [];
          const execution = [];
          for (let i=0;i<pending;i++) {
            const start = performance.now();
            const job = await claimMailDelivery<{id:string}>(client);
            elapsed.push(performance.now()-start);
            assert.ok(job,'ready mail did not get claimed');
            await client.query("UPDATE mail_delivery SET state='sent',completed_at=clock_timestamp() WHERE id=$1",[job.id]);
            execution.push(await measuredClaim(client));
            const done = await client.query("UPDATE mail_delivery SET state='sent',completed_at=clock_timestamp() WHERE state='preparing'");
            assert.equal(done.rowCount,1,'the measured statement did not claim one delivery');
          }
          const serverP95 = p95(execution);
          sample.diagnostic(`${mode} #${run}, ${owners} waiting owners: wake+claim p95 ${serverP95.toFixed(3)} ms PostgreSQL, `+
            `${p95(elapsed).toFixed(3)} ms round trip`);
        sample.diagnostic(split());
          if (owners===50_000) sample.diagnostic('indexes: '+await indexScans(client));
          await planOnBudgetMiss(sample,client,serverP95);
          times.push({owners,p95:serverP95});
        }
      } finally { client.release(); }
      for (const {owners,p95} of times) assert.ok(p95<=2,`${owners} waiting owners: claim p95 ${p95.toFixed(3)} ms exceeds 2 ms`);
    });
  });
}

for (const mode of perfStatsModes()) {
  for (const [owners, perOwner] of [[1,50_000],[5_000,10]] as const) {
    test(`r3 backlog: ${owners} ready owners × ${perOwner} letters (${mode})`,async t => {
      const f = await mailFixture(t);
      const {pool} = f.db;
      const issue = await f.issue('Смена получателей транспортной накладной');
      await disablePerfAutoAnalyze(pool,tables);
      const people = owners===1 ? 100 : owners;
      const volume = owners===1 ? perOwner/people : perOwner;
      const inserted = await pool.query(`WITH people AS (
        INSERT INTO users(email,name,language) SELECT 'claim-'||n||'-'||gen_random_uuid()||'@taskcup.test','Диспетчер '||n,'ru'
        FROM generate_series(1,$1) n RETURNING id
      ) INSERT INTO mail_delivery(user_id,issue_id,test_to,state,available_at,items,attempts)
      SELECT id,$3::uuid,CASE WHEN $3::uuid IS NULL THEN 'sink@taskcup.test' END,
        CASE WHEN n%3=0 THEN 'retry' ELSE 'queued' END,statement_timestamp()-(n%89+1)*interval '1 second',
        CASE WHEN $3::uuid IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object(
          'kind','updated','fields',ARRAY['title','assigneeId'],'issueId',$3::uuid,'projectId',$4::uuid,
          'actorId',$5::uuid,'at',statement_timestamp())) END,
        CASE WHEN n%3=0 THEN 1+n%4 ELSE 0 END
      FROM people CROSS JOIN generate_series(1,$2) n`,[people,volume,owners===1 ? issue.id : null,f.main.id,f.admin.id]);
      assert.equal(inserted.rowCount,owners*perOwner);
      await settleMailHeads(pool);
      await analyzePerfTables(pool,mode,tables);
      const client = await pool.connect();
      try {
        for (let run=1;run<=1;run++) await t.test('sample '+run,async sample => {
          const execution = [];
          const elapsed = [];
          for (let i=0;i<40;i++) {
            const start = performance.now();
            const job = await claimMailDelivery<{id:string}>(client);
            elapsed.push(performance.now()-start);
            assert.ok(job,'ready mail did not get claimed');
            await client.query("UPDATE mail_delivery SET state='sent',completed_at=clock_timestamp() WHERE id=$1",[job.id]);
            execution.push(await measuredClaim(client));
            const done = await client.query("UPDATE mail_delivery SET state='sent',completed_at=clock_timestamp() WHERE state='preparing'");
            assert.equal(done.rowCount,1);
          }
          const server = p95(execution);
          sample.diagnostic('claim indexes: '+await indexScans(client));
          sample.diagnostic(`${mode} #${run}: wake+claim p95 ${server.toFixed(3)} ms PostgreSQL, ${p95(elapsed).toFixed(3)} ms round trip`);
        sample.diagnostic(split());
          await planOnBudgetMiss(sample,client,server);
          assert.ok(server<=2,`claim p95 ${server.toFixed(3)} ms exceeds 2 ms`);
        });
      } finally { client.release(); }
    });
  }
}

// An enqueue that appends to a grouped letter holds the head row FOR UPDATE until it commits.
for (const mode of perfStatsModes()) {
  test(`a claim walks past a row-locked head among 5 000 due owners within 2 ms p95 (${mode})`,async t => {
    const f = await mailFixture(t);
    const {pool} = f.db;
    await disablePerfAutoAnalyze(pool,tables);
    const owners = await people(f,'due',5_000);
    await pool.query(`INSERT INTO mail_delivery(user_id,test_to,available_at)
      SELECT id,'sink@taskcup.test',now()-(1+n%300)*interval '1 second'
      FROM unnest($1::uuid[]) WITH ORDINALITY o(id,n) CROSS JOIN generate_series(1,2)`,[owners]);
    await seedWaitingOwners(f,10_000);
    await analyzePerfTables(pool,mode,tables);
    const client = await pool.connect();
    const holder = await pool.connect();
    try {
      for (let run=1;run<=3;run++) await t.test('sample '+run,async sample => {
        const execution = [];
        for (let i=0;i<20;i++) {
          // Lock the head this claim would take, as a concurrent enqueue does.
          const {rows:[front]} = await client.query<{delivery_id:string}>(`SELECT delivery_id FROM mail_delivery_queue_heads
            WHERE lane='transactional' AND due ORDER BY due_since,queue_owner LIMIT 1`);
          await holder.query('BEGIN');
          await holder.query('SELECT FROM mail_delivery WHERE id=$1 FOR UPDATE',[front!.delivery_id]);
          try {
            const job = await claimMailDelivery<{id:string}>(client);
            assert.ok(job && job.id!==front!.delivery_id,'the claim waited for or took the locked head');
            await client.query("UPDATE mail_delivery SET state='sent',completed_at=clock_timestamp() WHERE id=$1",[job.id]);
            await client.query('BEGIN');
            execution.push(await measuredClaim(client));
            await client.query('ROLLBACK');
          } finally { await holder.query('ROLLBACK'); }
        }
        const server = p95(execution);
        sample.diagnostic(`${mode} #${run}: locked head, wake+claim p95 ${server.toFixed(3)} ms PostgreSQL`);
        sample.diagnostic(split());
        await planOnBudgetMiss(sample,client,server);
        assert.ok(server<=2,`claim p95 under head contention ${server.toFixed(3)} ms exceeds 2 ms`);
      });
    } finally {
      client.release();
      holder.release();
    }
  });
}

// Daily digests of one time zone become due in the same second.
for (const mode of perfStatsModes()) {
  test(`claims stay within 2 ms p95 while 20 000 digests become due at once (${mode})`,async t => {
    const f = await mailFixture(t);
    const {pool} = f.db;
    await disablePerfAutoAnalyze(pool,tables);
    const digests = await people(f,'wave',20_000);
    const at = (await pool.query<{at:Date}>("SELECT now()+interval '30 seconds' AS at")).rows[0]!.at;
    await pool.query(`INSERT INTO mail_delivery(user_id,digest,group_key,available_at)
      SELECT id,true,id::text||':daily:wave',$2 FROM unnest($1::uuid[]) id`,[digests,at]);
    await settleMailHeads(pool);
    await seedWaitingOwners(f,10_000);
    await analyzePerfTables(pool,mode,tables);
    await new Promise(resolve => setTimeout(resolve,Math.max(0,at.getTime()-Date.now()+50)));
    const client = await pool.connect();
    try {
      for (let run=1;run<=1;run++) await t.test('sample '+run,async sample => {
        const execution = [];
        for (let i=0;i<40;i++) {
          const job = await claimMailDelivery<{id:string}>(client);
          assert.ok(job,'a due digest was not claimed');
          await client.query("UPDATE mail_delivery SET state='sent',completed_at=clock_timestamp() WHERE id=$1",[job.id]);
          execution.push(await measuredClaim(client));
          await client.query("UPDATE mail_delivery SET state='sent',completed_at=clock_timestamp() WHERE state='preparing'");
        }
        const {rows:[left]} = await pool.query<{n:number}>(
          'SELECT count(*)::int AS n FROM mail_delivery_queue_heads WHERE NOT due AND ready_at<=now()');
        const server = p95(execution);
        sample.diagnostic(`${mode} #${run}: wave, wake+claim p95 ${server.toFixed(3)} ms PostgreSQL, ${left!.n} heads still to wake`);
        sample.diagnostic(split());
        await planOnBudgetMiss(sample,client,server);
        assert.ok(server<=2,`claim p95 during the digest wave ${server.toFixed(3)} ms exceeds 2 ms`);
      });
    } finally { client.release(); }
  });
}
