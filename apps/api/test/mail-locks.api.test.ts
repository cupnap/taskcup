import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {Pool, PoolClient} from 'pg';
import {claimMailDelivery, mailRefreshPortion, mailWakeSql} from '../src/modules/mail/delivery-claims';
import {createGreenmailAccount} from './fixtures/greenmail';
import {mailReplicaFixture} from './fixtures/mail-replicas';
import {mailFixture} from './fixtures/mail-test';

type Fixture = Awaited<ReturnType<typeof mailFixture>>;
type Outcome = {done: true; code: string} | {done: false};
const enqueue = "INSERT INTO mail_delivery(user_id,test_to) VALUES ($1,'Рампа № 3 <rampa@taskcup.test>') RETURNING id";

async function people(f: Fixture, group: string, count: number) {
  return (await f.db.pool.query<{id: string}>(`INSERT INTO users(email,name,language)
    SELECT $1||'-'||n||'-'||gen_random_uuid()||'@taskcup.test','Экспедитор смены № '||n,'ru'
    FROM generate_series(1,$2) n RETURNING id`, [group, count])).rows.map(({id}) => id);
}

// Whether a statement finished within the time a lock wait would take, and how.
async function within(promise: Promise<unknown>, ms = 1000): Promise<Outcome> {
  const settled = promise.then(() => 'ok', (error: Error & {code?: string}) => error.code ?? error.message);
  return Promise.race([settled.then(code => ({done: true as const, code})), delay(ms).then(() => ({done: false as const}))]);
}

// Claims until the queue is empty, as one worker; every letter must be claimed exactly once.
async function drain(pool: Pool) {
  const client = await pool.connect();
  const claimed: string[] = [];
  try {
    for (let n = 0; n < 50; n++) {
      const job = await claimMailDelivery<{id: string}>(client);
      if (!job) break;
      claimed.push(job.id);
      await client.query("UPDATE mail_delivery SET state='sent',completed_at=now() WHERE id=$1", [job.id]);
    }
  } finally { client.release(); }
  return claimed;
}

async function rollback(...clients: PoolClient[]) {
  for (const client of clients) {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

// A REPEATABLE READ writer leaves both owners' refreshes to the dispatcher; a read-committed
// writer then creates the first owner's head. The wake must not wait for that head, and the writer must
// not wait for the head the wake holds: before, the two waited on each other until PostgreSQL broke the cycle.
test('a wake and a writer creating an owner head never wait for each other', async t => {
  const f = await mailFixture(t);
  const {pool} = f.db;
  const [one, two] = await people(f, 'concurrent', 2);
  const ids = [(await pool.query<{id: string}>(enqueue, [two])).rows[0]!.id];
  const deferred = await pool.connect();
  const writer = await pool.connect();
  const dispatcher = await pool.connect();
  try {
    await deferred.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    for (const owner of [one!, two!]) ids.push((await deferred.query<{id: string}>(enqueue, [owner])).rows[0]!.id);
    await deferred.query('COMMIT');
    await writer.query('BEGIN');
    ids.push((await writer.query<{id: string}>(enqueue, [one])).rows[0]!.id);
    await dispatcher.query('BEGIN');
    const wake = await within(dispatcher.query(mailWakeSql, [mailRefreshPortion]));
    assert.deepEqual(wake, {done: true, code: 'ok'}, 'the wake waited for the writer creating a head');
    const second = writer.query<{id: string}>(enqueue, [two]);
    assert.deepEqual(await within(second), {done: true, code: 'ok'}, 'the writer waited for the head the wake holds');
    ids.push((await second).rows[0]!.id);
    await writer.query('COMMIT');
    await dispatcher.query('COMMIT');
  } finally { await rollback(deferred, writer, dispatcher); }
  assert.deepEqual((await drain(pool)).sort(), [...ids].sort());
  assert.equal((await pool.query('SELECT FROM mail_delivery_head_refreshes')).rowCount, 0);
});

// EnqueueNotifications writes one owner per statement, so two transactions can reach two
// owners in opposite orders. Neither writer waits for the other on a queue head, whether the heads exist
// or the two transactions are creating them.
for (const heads of ['existing', 'new', 'new under repeatable read'] as const) test(`two writers reaching two owners in opposite orders do not deadlock (${heads} heads)`, async t => {
  const f = await mailFixture(t);
  const {pool} = f.db;
  const [a, b] = await people(f, 'pair-' + heads, 2);
  const ids: string[] = [];
  if (heads === 'existing') for (const owner of [a!, b!]) ids.push((await pool.query<{id: string}>(enqueue, [owner])).rows[0]!.id);
  const first = await pool.connect();
  const second = await pool.connect();
  try {
    const begin = heads==='new under repeatable read' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN';
    await first.query(begin);
    await second.query(begin);
    ids.push((await first.query<{id: string}>(enqueue, [a])).rows[0]!.id);
    ids.push((await second.query<{id: string}>(enqueue, [b])).rows[0]!.id);
    const crossed = [first.query<{id: string}>(enqueue, [b]), second.query<{id: string}>(enqueue, [a])];
    const outcomes = await Promise.all(crossed.map(write => within(write)));
    assert.deepEqual(outcomes, [{done: true, code: 'ok'}, {done: true, code: 'ok'}], 'a writer waited on the other writer');
    for (const write of crossed) ids.push((await write).rows[0]!.id);
    const commits = await Promise.all([within(first.query('COMMIT')),within(second.query('COMMIT'))]);
    assert.deepEqual(commits,[{done:true,code:'ok'},{done:true,code:'ok'}]);
  } finally { await rollback(first, second); }
  const {rows:turns} = await pool.query<{owner_id:string}>(`SELECT owner_id FROM mail_delivery_turns
    WHERE lane='transactional' AND owner_id=ANY($1::uuid[]) ORDER BY owner_id`,[[a,b]]);
  assert.deepEqual(turns.map(turn=>turn.owner_id),[a,b].sort());
  assert.equal((await pool.query('SELECT FROM mail_delivery_legacy_turn_updates')).rowCount,0);
  assert.deepEqual((await drain(pool)).sort(), [...ids].sort());
});

// The claim picks one lane; when every due letter of it is held by another transaction,
// the other lanes are still served.
for (const held of ['security', 'transactional'] as const) test(`a held ${held} lane does not stop the next lane`, async t => {
  const f = await mailFixture(t);
  const {pool} = f.db;
  const [user, other] = await people(f, 'lanes-' + held, 2);
  const blocked = held === 'security'
    ? `INSERT INTO mail_delivery(user_id,verify_address,available_at) VALUES ($1,true,now()) RETURNING id`
    : enqueue;
  const {rows: [locked]} = await pool.query<{id: string}>(blocked, [user]);
  const next = held === 'security'
    ? (await pool.query<{id: string}>(enqueue, [other])).rows[0]!.id
    : (await pool.query<{id: string}>(`INSERT INTO mail_delivery(user_id,digest,group_key,available_at)
        VALUES ($1::uuid,true,$1::uuid::text||':daily:сегодня',now()) RETURNING id`, [other])).rows[0]!.id;
  const holder = await pool.connect();
  const worker = await pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT FROM mail_delivery WHERE id=$1 FOR UPDATE', [locked!.id]);
    const job = await claimMailDelivery<{id: string}>(worker);
    assert.equal(job?.id, next, `a locked ${held} letter stopped the other lanes`);
  } finally { await rollback(holder, worker); }
});

// The SMTP admission lock is cluster-wide. While a writer keeps the transaction that creates
// an owner's head open, the other owners' mail still leaves from every replica.
test('a writer holding a new owner head open does not stop the other owners on four replicas', {timeout: 180_000}, async t => {
  const {f, start} = await mailReplicaFixture(t);
  const {pool} = f.db;
  const [inbox, other] = [await createGreenmailAccount(), await createGreenmailAccount()];
  const sql = 'INSERT INTO mail_delivery(user_id,test_to) VALUES ($1,$2) RETURNING id';
  await f.configureSmtp();
  await pool.query("UPDATE mail_smtp SET retry_after=now()+interval '1 hour'");
  for (let replica = 0; replica < 4; replica++) await start();
  const deferred = await pool.connect();
  const writer = await pool.connect();
  try {
    await deferred.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const first = (await deferred.query<{id: string}>(sql, [f.admin.id, inbox.email])).rows[0]!.id;
    await deferred.query('COMMIT');
    await writer.query('BEGIN');
    const writerPid = (await writer.query<{pid: number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    const pending = (await writer.query<{id: string}>(sql, [f.admin.id, inbox.email])).rows[0]!.id;
    const unrelated = [(await pool.query<{id: string}>(sql, [f.member.id, other.email])).rows[0]!.id];
    await pool.query('UPDATE mail_smtp SET retry_after=NULL');
    unrelated.push((await pool.query<{id: string}>(sql, [f.viewer.id, other.email])).rows[0]!.id);
    let waitedOnWriter = 0;
    const deadline = performance.now() + 7000;
    let sent = 0;
    while (performance.now() < deadline && sent < unrelated.length) {
      const {rows: [state]} = await pool.query<{sent: number; waiting: number}>(`SELECT
        (SELECT count(*)::int FROM mail_delivery WHERE id=ANY($1::uuid[]) AND state='sent') AS sent,
        (SELECT count(*)::int FROM pg_stat_activity a WHERE a.datname=current_database() AND $2=ANY(pg_blocking_pids(a.pid))) AS waiting`,
      [unrelated, writerPid]);
      sent = state!.sent;
      waitedOnWriter = Math.max(waitedOnWriter, state!.waiting);
      await delay(50);
    }
    assert.equal(waitedOnWriter, 0, 'a session waited for the writer');
    assert.equal(sent, unrelated.length, 'other owners\' mail did not leave while the writer was open');
    assert.equal((await writer.query<{n: number}>("SELECT count(*)::int AS n FROM mail_delivery WHERE id=$1 AND state='queued'",
      [pending])).rows[0]!.n, 1, 'the writer transaction ended before the check');
    await writer.query('COMMIT');
    const deadlineAll = performance.now() + 30_000;
    let states: string[] = [];
    while (performance.now() < deadlineAll) {
      states = (await pool.query<{state: string}>('SELECT state FROM mail_delivery WHERE id=ANY($1::uuid[]) ORDER BY id',
        [[first, pending, ...unrelated]])).rows.map(({state}) => state);
      if (states.every(state => state === 'sent')) break;
      await delay(100);
    }
    assert.deepEqual(states, ['sent', 'sent', 'sent', 'sent'], 'the writer\'s owner did not drain after commit');
  } finally { await rollback(deferred, writer); }
});
