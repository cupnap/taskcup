import assert from 'node:assert/strict';
import {test} from 'node:test';
import {claimMailDelivery, mailQueueOwnersBackfill} from '../src/modules/mail/delivery-claims';
import '../src/modules/mail/queue-backfill';
import {backfillFixture} from './backfill-fixture';

// Its own file: whether the owner fill is complete is shared by the whole test process.
// Letters from before the upgrade are served first while the owner fill runs, but a password
// reset written after the upgrade does not wait behind them.
test('a password reset written during the owner fill goes ahead of the letters queued before the upgrade', async t => {
  const fixture = await backfillFixture(t, '3470', async pool => {
    const {rows: people} = await pool.query<{id: string}>(`INSERT INTO users(email,name,language)
      SELECT 'svodka-'||n||'@taskcup.test','Получатель сводки '||n,'ru' FROM generate_series(1,40) n RETURNING id`);
    await pool.query(`INSERT INTO mail_delivery(user_id,digest,group_key,available_at)
      SELECT id,true,id::text||':daily:2026-12-01',now()-interval '10 minutes' FROM unnest($1::uuid[]) id`, [people.map(({id}) => id)]);
  });
  const {pool} = fixture.db;
  assert.equal((await fixture.progress(mailQueueOwnersBackfill))?.completed, false);
  const {rows: [user]} = await pool.query<{id: string}>(`INSERT INTO users(email,name,language)
    VALUES ('dispetcher@taskcup.test','Диспетчер смены','ru') RETURNING id`);
  const {rows: [reset]} = await pool.query<{id: string}>(`INSERT INTO mail_delivery(user_id,security_kind,security_address_hash,
      security_address_verified_at,available_at)
    VALUES ($1,'password-reset',encode(sha256(convert_to('dispetcher@taskcup.test','UTF8')),'hex'),now(),now()) RETURNING id`,
  [user!.id]);
  const client = await pool.connect();
  try {
    assert.equal((await claimMailDelivery<{id: string}>(client))?.id, reset!.id);
    const legacy = await claimMailDelivery<{id: string; digest: boolean}>(client);
    assert.equal(legacy?.digest, true, 'the letters from before the upgrade follow');
  } finally { client.release(); }
});

const securitySql = "INSERT INTO mail_delivery(user_id,verify_address) VALUES($1,true) RETURNING id";

async function upgrade(t: Parameters<typeof backfillFixture>[0]) {
  const setup = await backfillFixture(t, '3470', async pool => {
    await pool.query(`INSERT INTO users(email,name,language)
      SELECT 'dispatch-'||n||'@taskcup.test','Сводка экспедитора № '||n,'ru' FROM generate_series(1,2080) n`);
    await pool.query(`INSERT INTO mail_delivery(user_id,digest,group_key,available_at)
      SELECT id,true,id::text||':daily:2026-11-30',statement_timestamp()-interval '2 hours' FROM users
      WHERE email LIKE 'dispatch-%'`);
  });
  assert.equal((await setup.progress(mailQueueOwnersBackfill))?.completed,false);
  const {rows:legacy} = await setup.db.pool.query<{id:string}>("SELECT id FROM mail_delivery WHERE queue_owner IS NULL AND state='queued'");
  assert.ok(legacy.length>1000,'initial legacy backlog must remain');
  const people = (await setup.db.pool.query<{id:string}>("SELECT id FROM users WHERE email LIKE 'dispatch-%' ORDER BY email LIMIT 3")).rows;
  return {pool:setup.db.pool, user:people[0]!.id, other:people[1]!.id, legacyIds:new Set(legacy.map(r=>r.id))};
}

test('during fill, a lock on one security letter does not stop 2,080 ready legacy letters', async t => {
  const {pool,user,legacyIds} = await upgrade(t);
  const reset = (await pool.query<{id:string}>(securitySql,[user])).rows[0]!.id;
  const holder = await pool.connect(), worker = await pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT FROM mail_delivery WHERE id=$1 FOR UPDATE',[reset]);
    const observed: (string | undefined)[] = [];
    for (let attempt=0;attempt<5;attempt++) {
      const job = await claimMailDelivery<{id:string;digest:boolean}>(worker);
      observed.push(job?.id);
    }
    await holder.query('ROLLBACK');
    const after = await claimMailDelivery<{id:string;digest:boolean}>(worker);
    t.diagnostic(JSON.stringify({legacyClaims:observed.filter(id => id && legacyIds.has(id)).length, firstAfterUnlock:after?.id === reset}));
    assert.equal(new Set(observed).size, 5, 'five distinct legacy letters were claimed');
    assert.ok(observed.every(id => id && legacyIds.has(id)));
    assert.equal(after?.id, reset, 'security resumes priority once the writer releases the lock');
  } finally { await holder.query('ROLLBACK'); holder.release(); worker.release(); }
});

test('during fill, a committed security letter with a deferred head still gets priority', async t => {
  const {pool,other,legacyIds} = await upgrade(t);
  const writer = await pool.connect(), worker = await pool.connect();
  try {
    await writer.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const reset = (await writer.query<{id:string}>(securitySql,[other])).rows[0]!.id;
    await writer.query('COMMIT');
    const {rowCount:heads} = await pool.query('SELECT FROM mail_delivery_queue_heads WHERE delivery_id=$1', [reset]);
    assert.equal(heads, 0, 'the writer deferred the security head');
    const jobs: string[] = [];
    for (let attempt=0;attempt<5;attempt++) {
      const job = await claimMailDelivery<{id:string;digest:boolean}>(worker);
      jobs.push(job?.id===reset ? 'security' : job && legacyIds.has(job.id) ? 'legacy' : 'unexpected');
    }
    t.diagnostic(JSON.stringify({jobs}));
    assert.deepEqual(jobs, ['security', 'legacy', 'legacy', 'legacy', 'legacy']);
  } finally { await writer.query('ROLLBACK'); writer.release(); worker.release(); }
});
