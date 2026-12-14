import assert from 'node:assert/strict';
import {test} from 'node:test';
import {claimMailDelivery} from '../src/modules/mail/delivery-claims';
import {backfillFixture} from './backfill-fixture';
import {mailFixture} from './fixtures/mail-test';

type Fixture = Pick<Awaited<ReturnType<typeof mailFixture>>, 'db'>;

async function users({db:{pool}}: Fixture, group: string, count: number) {
  const {rows} = await pool.query<{id:string}>(`INSERT INTO users(email,name,language)
    SELECT $1||'-'||n||'@taskcup.test','Кладовщик № '||n,'ru'
    FROM generate_series(1,$2) n RETURNING id`, [group, count]);
  return rows.map(({id}) => id);
}

async function dispatch(f: Fixture, earlier: string[], newcomers: string[], insert: string) {
  const worker = await f.db.pool.connect();
  const served: string[] = [];
  try {
    for (let turn = 0; turn < earlier.length + newcomers.length; turn++) {
      if (turn < newcomers.length) await f.db.pool.query(insert, [[newcomers[turn]]]);
      const job = await claimMailDelivery<{id:string; user_id:string}>(worker);
      assert.ok(job, `claim ${turn + 1} left a ready letter in the queue`);
      served.push(job.user_id);
      await worker.query("UPDATE mail_delivery SET state='sent',completed_at=now() WHERE id=$1", [job.id]);
    }
    assert.equal(await claimMailDelivery(worker), undefined);
  } finally { worker.release(); }
  assert.deepEqual(new Set(served), new Set([...earlier, ...newcomers]));
  const first = new Set(earlier);
  let overtakes = 0;
  for (const id of served) {
    if (!first.delete(id)) overtakes++;
    if (!first.size) break;
  }
  assert.equal(overtakes, 0, 'new owners claimed before the last owner that was already ready');
}

for (const clock of ['statement_timestamp()', 'clock_timestamp()']) {
  for (const [lane, column, value] of [
    ['transactional', 'test_to', "'Склад <sklad@taskcup.test>'"],
    ['security', 'verify_address', 'true'],
  ] as const) {
    test(`300 owners released by one READ COMMITTED update with ${clock} in ${lane} keep their turns`, async t => {
      const f = await mailFixture(t);
      const earlier = await users(f, 'release', 300);
      const newcomers = await users(f, 'new', 100);
      const insert = `INSERT INTO mail_delivery(user_id,${column}) SELECT id,${value} FROM unnest($1::uuid[]) id`;
      await f.db.pool.query(`INSERT INTO mail_delivery(user_id,${column},available_at)
        SELECT id,${value},'infinity' FROM unnest($1::uuid[]) id`, [earlier]);
      await f.db.pool.query(`UPDATE mail_delivery SET available_at=${clock} WHERE user_id=ANY($1::uuid[])`, [earlier]);
      assert.equal((await f.db.pool.query('SELECT FROM mail_delivery_head_refreshes')).rowCount, 268);
      await dispatch(f, earlier, newcomers, insert);
    });
  }
}

for (const [kind, count, columns, values, newcomerColumn, newcomerValue] of [
  ['grouped letters', 480, 'test_to,group_key', "'Склад <sklad@taskcup.test>',id::text||':grouped'", 'test_to', "'sklad@taskcup.test'"],
  ['daily digests', 100, 'digest,group_key', "true,id::text||':daily'", 'digest', 'true'],
  ['SMTP retries', 100, 'test_to,state,attempts,last_error', "'sklad@taskcup.test','retry',1,'SMTP_UNAVAILABLE'", 'test_to', "'sklad@taskcup.test'"],
] as const) {
  test(`${count} owners of ${kind} become ready together and go before new owners`, async t => {
    const f = await mailFixture(t);
    const earlier = await users(f, 'scheduled', count);
    const later = await users(f, 'new', count);
    const {rows:[schedule]} = await f.db.pool.query<{deadline:string}>(
      "SELECT (clock_timestamp()+interval '5 seconds')::text AS deadline");
    const {deadline} = schedule!;
    for (let start = 0; start < earlier.length; start += 24) {
      await f.db.pool.query(`INSERT INTO mail_delivery(user_id,${columns},available_at)
        SELECT id,${values},$2 FROM unnest($1::uuid[]) id`, [earlier.slice(start, start + 24), deadline]);
    }
    assert.equal((await f.db.pool.query('SELECT FROM mail_delivery_queue_heads WHERE due')).rowCount, 0);
    await f.db.pool.query('SELECT pg_sleep_until($1)', [deadline]);
    await dispatch(f, earlier, later, `INSERT INTO mail_delivery(user_id,${newcomerColumn})
      SELECT id,${newcomerValue} FROM unnest($1::uuid[]) id`);
  });
}

test('the FIFO migration preserves scheduled heads and deferred refreshes from the previous worker', async t => {
  const inbox = 'Склад <sklad@taskcup.test>';
  const f = await backfillFixture(t, '3494', async pool => {
    const {rows:[owner]} = await pool.query<{id:string}>(`INSERT INTO users(email,name,language)
      VALUES ('scheduled@taskcup.test','Кладовщик утренней смены','ru') RETURNING id`);
    const {rows:[schedule]} = await pool.query<{deadline:string}>(
      "SELECT (clock_timestamp()+interval '1 second')::text AS deadline");
    const {deadline} = schedule!;
    await pool.query(`INSERT INTO mail_delivery(user_id,test_to,available_at) VALUES ($1,$2,$3)`,
      [owner!.id, inbox, deadline]);
    assert.equal((await pool.query('SELECT FROM mail_delivery_queue_heads WHERE NOT due')).rowCount, 1);
    const writer = await pool.connect();
    try {
      await writer.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await writer.query(`WITH person AS (
        INSERT INTO users(email,name,language) VALUES ('deferred@taskcup.test','Кладовщик ночной смены','ru') RETURNING id
      ) INSERT INTO mail_delivery(user_id,test_to,available_at) SELECT id,$1,$2 FROM person`, [inbox, deadline]);
      await writer.query('COMMIT');
      assert.equal((await writer.query('SELECT FROM mail_delivery_head_refreshes')).rowCount, 1);
      await writer.query('SELECT pg_sleep_until($1)', [deadline]);
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }
  });
  const {rows} = await f.db.pool.query<{user_id:string}>('SELECT user_id FROM mail_delivery');
  await dispatch(f, rows.map(({user_id}) => user_id), await users(f, 'new-after-migration', 1),
    "INSERT INTO mail_delivery(user_id,test_to) SELECT id,'sklad@taskcup.test' FROM unnest($1::uuid[]) id");
});
