import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Client} from 'pg';
import {claimMailDelivery} from '../src/modules/mail/delivery-claims';
import {settleMailHeads} from './fixtures/mail-heads';
import {mailFixture} from './fixtures/mail-test';

type Fixture = Awaited<ReturnType<typeof mailFixture>>;
type Mode = 'baseline' | 'stream' | 'half-rate' | 'bursts' | 'oldest-locked';

const incumbentCount = 120;
const lettersEach = 4;
const arrivalCount = 600;

const users = async (f: Fixture, group: string, count: number) => (await f.db.pool.query<{id: string}>(`
  INSERT INTO users(email,name,language) SELECT $1||'-'||n||'-'||gen_random_uuid()||'@taskcup.test','Кладовщик № '||n,'ru'
  FROM generate_series(1,$2) n RETURNING id`, [group, count])).rows.map(({id}) => id);
const letters = (f: Fixture, owners: string[], each: number) => f.db.pool.query(`
  INSERT INTO mail_delivery(user_id,test_to,available_at)
  SELECT id,'Склад <sklad@taskcup.test>',clock_timestamp() FROM unnest($1::uuid[]) id CROSS JOIN generate_series(1,$2)`,
[owners, each]);

// Positions are claim numbers. Incumbents each have four letters at the start; arrivals bring one letter each.
async function run(f: Fixture, mode: Mode) {
  const incumbents = await users(f, 'incumbent', incumbentCount);
  const incumbent = new Set(incumbents);
  const arrivals = mode === 'baseline' ? [] : await users(f, 'arrival', arrivalCount);
  await letters(f, incumbents, lettersEach);
  await settleMailHeads(f.db.pool);
  const holder = mode === 'oldest-locked' ? new Client({connectionString:f.db.pool.options.connectionString}) : undefined;
  const client = await f.db.pool.connect();
  const lastServed = new Map<string, number>();
  const firstServed = new Map<string, number>();
  const latestClaim = new Map<string, number>();
  const incumbentTurn = new Map(incumbents.map(id => [id, incumbentCount]));
  const gaps: number[] = [];
  const lettersServed = new Map<string, number>();
  let arrivalsWritten = 0;
  let waitingArrivals = 0;
  let waitingIncumbents = incumbentCount;
  let incumbentOverdue = 0;
  let locked: string | undefined;
  try {
    if (holder) {
      // An independent writer holds the oldest letter through the first 600 claims.
      // Only the dispatcher uses the application's connection deadlines.
      await holder.connect();
      await holder.query('BEGIN');
      locked = (await holder.query<{user_id: string}>(`SELECT d.user_id FROM mail_delivery d WHERE d.id=(
        SELECT delivery_id FROM mail_delivery_queue_heads WHERE due AND lane='transactional' ORDER BY due_since,queue_owner LIMIT 1)
        FOR UPDATE`)).rows[0]!.user_id;
    }
    const claims = mode === 'half-rate' ? 2 * arrivals.length : incumbentCount * lettersEach + arrivals.length;
    for (let position = 1; position <= claims; position++) {
      if (position === 601 && holder) await holder.query('COMMIT');
      const joining = mode === 'half-rate' ? position % 2 : mode === 'bursts' ? (position % 4 === 1 ? 4 : 0) : 1;
      for (let n = 0; n < joining && arrivalsWritten < arrivals.length; n++) {
        const owner = arrivals[arrivalsWritten++]!;
        latestClaim.set(owner, position + waitingIncumbents + waitingArrivals);
        waitingArrivals++;
        await letters(f, [owner], 1);
      }
      const job = await claimMailDelivery<{id: string; user_id: string}>(client);
      if (!job) continue;
      if (!firstServed.has(job.user_id)) firstServed.set(job.user_id, position);
      if (incumbent.has(job.user_id)) {
        const count = (lettersServed.get(job.user_id) ?? 0) + 1;
        lettersServed.set(job.user_id, count);
        if (count === lettersEach) waitingIncumbents--;
        if (job.user_id !== locked) {
          gaps.push(position - (lastServed.get(job.user_id) ?? 0));
          incumbentOverdue = Math.max(incumbentOverdue, position - incumbentTurn.get(job.user_id)!);
          incumbentTurn.set(job.user_id, position + waitingIncumbents + waitingArrivals);
        }
      } else waitingArrivals--;
      lastServed.set(job.user_id, position);
      await client.query("UPDATE mail_delivery SET state='sent',completed_at=now() WHERE id=$1", [job.id]);
    }
  } finally {
    client.release();
    await holder?.end();
  }
  return {incumbents, arrivals, locked, firstServed, lettersServed, latestClaim, incumbentOverdue, maxGap: Math.max(...gaps)};
}

test('baseline: incumbents take turns with no new owners', async t => {
  const result = await run(await mailFixture(t), 'baseline');
  assert.equal(result.maxGap, incumbentCount);
  assert.equal(result.lettersServed.size, incumbentCount);
  assert.ok([...result.lettersServed.values()].every(count => count === lettersEach));
});

for (const mode of ['stream', 'half-rate', 'bursts', 'oldest-locked'] as const) {
  test(`new owners join the tail and get a turn within one round (${mode})`, async t => {
    const result = await run(await mailFixture(t), mode);
    const served = result.arrivals.map(id => result.firstServed.get(id) ?? Infinity);
    const latest = Math.max(...result.arrivals.map((id, i) => served[i]! - result.latestClaim.get(id)!));
    t.diagnostic(JSON.stringify({mode, maxIncumbentGap: result.maxGap, lastArrival: served.at(-1), claimsPastOneRound: latest}));
    assert.ok(served.every(Number.isFinite), 'every new owner was served');
    for (let n = 1; n < served.length; n++)
      assert.ok(served[n]! > served[n - 1]!, `new owner ${n + 1} overtook ${n}: positions ${served[n - 1]} and ${served[n]}`);
    assert.ok(latest <= 0, `a new owner waited ${latest} claims beyond one full round`);
    const waiting = result.incumbents.filter(id => id !== result.locked);
    assert.ok(waiting.every(id => result.firstServed.get(id)! < served[0]!), 'new owners queued behind the incumbent round');
    assert.equal(result.incumbentOverdue, 0, 'unblocked incumbents got another turn within the round they rejoined');
    assert.equal(result.lettersServed.size, result.incumbents.length);
    assert.ok([...result.lettersServed.values()].every(count => count === lettersEach));
  });
}

test('future verification retries cannot prevent dispatch of an already ready transactional letter',async t=>{
  const {db:{pool},member}=await mailFixture(t);
  const writer=await pool.connect(), worker=await pool.connect();
  try {
    const {rows:users}=await pool.query<{id:string}>(`INSERT INTO users(email,name,language)
      SELECT 'verify-'||n||'@taskcup.test','Сотрудник смены № '||n,'ru' FROM generate_series(1,768) n RETURNING id`);
    await writer.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const ready=(await writer.query<{id:string}>(`INSERT INTO mail_delivery(user_id,test_to)
      VALUES ($1,'Сверка <sklad@taskcup.test>') RETURNING id`,[member.id])).rows[0]!.id;
    await writer.query('COMMIT');
    const hits: (string | undefined)[] = [];
    for (let n=0;n<24;n++) {
      await writer.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await writer.query(`INSERT INTO mail_delivery(user_id,verify_address,available_at,state,attempts,last_error)
        SELECT v,true,statement_timestamp()+interval '10 minutes','retry',1,'SMTP_UNAVAILABLE' FROM unnest($1::uuid[]) v`,
      [users.slice(n*32,(n+1)*32).map(u=>u.id)]);
      await writer.query('COMMIT');
      const job=await claimMailDelivery<{id:string}>(worker);
      hits.push(job?.id);
    }
    t.diagnostic(JSON.stringify({firstTransactionalClaim: hits.indexOf(ready) + 1, emptyClaims: hits.filter(id => !id).length}));
    assert.equal(hits[0], ready, 'the ready owner had no turn despite the security letters not being due');
    assert.ok(hits.slice(1).every(id => id === undefined), 'future security letters were never claimed');
  } finally { await writer.query('ROLLBACK'); writer.release(); worker.release(); }
});
