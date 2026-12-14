import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Pool,PoolClient} from 'pg';
import {maintenanceTransaction} from '../src/core/transaction-settings';
import {claimMailDelivery, mailDeliveryClaimSql, wakeMailHeads} from '../src/modules/mail/delivery-claims';
import {mailFixture} from './fixtures/mail-test';

const tables = ['mail_delivery', 'mail_delivery_queue_heads', 'mail_delivery_head_refreshes'];
type Plan = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  Plans?: Plan[];
};

function nodes(plan: Plan): Plan[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

async function reads(client: PoolClient) {
  await client.query('SELECT pg_stat_force_next_flush()');
  await client.query('SELECT pg_stat_clear_snapshot()');
  return (await client.query<{relname:string; scanned:number; fetched:number}>(`SELECT relname,
    seq_tup_read::int AS scanned,idx_tup_fetch::int AS fetched
    FROM pg_stat_user_tables WHERE relname=ANY($1::text[]) ORDER BY relname`, [tables])).rows;
}

async function seedLetters(client: PoolClient, first: number, last: number) {
  await client.query('BEGIN');
  try {
    // Load the snapshot without firing the live head trigger or invalidating the consumer's plans.
    await client.query("SET LOCAL session_replication_role='replica'");
    await client.query(`WITH recipients AS (
      INSERT INTO users(email,name,language)
      SELECT 'dispatch-'||n||'@taskcup.test','Кладовщик № '||n,'ru'
      FROM generate_series($1::int,$2::int) n RETURNING id,email
    ), letters AS (
      INSERT INTO mail_delivery(user_id,test_to,available_at,queue_owner)
      SELECT id,'sklad@taskcup.test',CASE WHEN email~'[0-3]@' THEN now()+interval '2 days'
        WHEN email~'[4-6]@' THEN now()-interval '10 minutes' ELSE now()-interval '1 hour' END,'user:'||id
      FROM recipients RETURNING id,queue_owner,available_at
    )
    INSERT INTO mail_delivery_queue_heads(lane,queue_owner,delivery_id,ready_at,due,due_since)
    SELECT 'transactional',queue_owner,id,available_at,available_at<now()-interval '30 minutes',
      CASE WHEN available_at<now()-interval '30 minutes' THEN available_at END FROM letters`, [first,last]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function seed(pool: Pool) {
  const writer = await pool.connect();
  try {
    for (let first = 1; first <= 30000; first += 5000) {
      await seedLetters(writer,first,first+4999);
    }
  } finally { writer.release(); }
  await maintenanceTransaction(pool,client=>client.query(`INSERT INTO mail_delivery_head_refreshes(lane,queue_owner,dispatched)
    SELECT (ARRAY['security','transactional','bulk'])[1+n%3],'user:'||gen_random_uuid(),false
    FROM generate_series(1,20000) n`));
}

for (const mode of ['stale', 'fresh', 'warm-on-empty'] as const) {
  test(`20 claims seek 30 000 heads and 20 000 deferred refreshes (${mode})`, async t => {
    const {db:{pool}} = await mailFixture(t);
    for (const table of tables) await pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
    const client = await pool.connect();
    try {
      if (mode === 'warm-on-empty') {
        await client.query('ANALYZE ' + tables.join(','));
        for (let poll = 0; poll < 8; poll++) assert.equal(await claimMailDelivery(client), undefined);
      }
      await seed(pool);
      if (mode === 'fresh') await client.query('ANALYZE ' + tables.join(','));
      const before = await reads(client);
      const plans: string[] = [];
      const delimiter = 'plan:\n';
      const record = ({message}: {message?:string}) => {
        if (message?.includes(delimiter)) plans.push(message.slice(message.indexOf(delimiter) + delimiter.length));
      };
      await client.query("LOAD 'auto_explain'");
      await client.query("SET auto_explain.log_level=notice; SET auto_explain.log_format=json; SET auto_explain.log_nested_statements=on; SET auto_explain.log_analyze=on; SET auto_explain.log_timing=off; SET auto_explain.log_min_duration=0");
      client.on('notice', record);
      try {
        await wakeMailHeads(client);
        assert.ok(await claimMailDelivery(client));
      } finally {
        client.off('notice', record);
        await client.query("SET auto_explain.log_min_duration=-1");
      }
      for (let turn = 1; turn < 20; turn++) assert.ok(await claimMailDelivery(client));
      const deltas = (await reads(client)).map(({relname, scanned, fetched}, index) => ({
        relname, scanned: scanned - before[index]!.scanned, fetched: fetched - before[index]!.fetched,
      }));
      t.diagnostic(JSON.stringify(deltas));
      const explained = plans.map(plan => JSON.parse(plan) as {Plan:Plan; 'Query Text'?:string});
      const executed = explained.flatMap(({Plan}) => nodes(Plan))
        .filter(node => (node['Actual Loops'] ?? 0) > 0);
      const scans = new Set(executed.filter(node => node['Node Type'] === 'Seq Scan').map(node => node['Relation Name']));
      if (tables.some(table => scans.has(table))) {
        for (const explanation of explained) {
          if (nodes(explanation.Plan).some(node => node['Node Type']==='Seq Scan'
            && (node['Actual Loops'] ?? 0)>0 && tables.includes(node['Relation Name'] ?? ''))) {
            t.diagnostic(explanation['Query Text'] ?? JSON.stringify(explanation.Plan));
          }
        }
      }
      for (const table of tables) assert.ok(!scans.has(table), table + ' was scanned in a nested plan');
      for (const node of executed.filter(node => node['Node Type'] === 'Sort')) {
        const sorted = node.Plans?.[0]?.['Actual Rows'] ?? 0;
        assert.ok(sorted <= 32, 'a nested plan sorted ' + sorted + ' input rows');
      }
      const indexes = new Set(executed.map(node => node['Index Name']));
      assert.ok(indexes.has('mail_delivery_head_refreshes_lane_ready'));
      assert.ok(indexes.has('mail_delivery_queue_heads_fifo'));
      for (const {relname, scanned, fetched} of deltas) {
        assert.equal(scanned, 0, relname + ' was scanned sequentially');
        assert.ok(fetched <= 2_500, `${relname} fetched ${fetched} rows to claim 20 letters`);
      }
    } finally { client.release(); }
  });
}

for (const mode of ['stale', 'fresh'] as const) {
  test(`one enqueue of 3 000 owners defers bounded work (${mode})`, async t => {
    const {db:{pool}} = await mailFixture(t);
    await pool.query('ALTER TABLE mail_delivery SET (autovacuum_enabled=false)');
    const client = await pool.connect();
    try {
      if (mode === 'fresh') await client.query('ANALYZE mail_delivery');
      const before = await reads(client);
      await client.query(`WITH recipients AS (
        INSERT INTO users(email,name,language)
        SELECT 'enqueue-'||n||'@taskcup.test','Кладовщик № '||n,'ru' FROM generate_series(1,3000) n RETURNING id
      ) INSERT INTO mail_delivery(user_id,test_to)
        SELECT id,'Склад <sklad@taskcup.test>' FROM recipients`);
      const after = await reads(client);
      const fetched = after[0]!.fetched - before[0]!.fetched;
      t.diagnostic(`one statement fetched ${fetched} letters for 3 000 owners`);
      assert.equal(after[0]!.scanned - before[0]!.scanned, 0);
      assert.ok(fetched <= 3_000);
      const pending = await client.query('SELECT FROM mail_delivery_head_refreshes');
      assert.equal(pending.rowCount, 2_968);
    } finally { client.release(); }
  });
}

test('ordinary dispatch keeps one head update and retires the old wait index and FIFO objects', async t => {
  const {db:{pool}, member} = await mailFixture(t);
  const client = await pool.connect();
  try {
    await client.query("INSERT INTO mail_delivery(user_id,test_to) VALUES ($1,'Склад <sklad@taskcup.test>')", [member.id]);
    await client.query('BEGIN');
    await client.query("UPDATE mail_delivery SET items='[{\"kind\":\"updated\"}]' WHERE user_id=$1", [member.id]);
    const {rows:[result]} = await client.query<{'QUERY PLAN': [{Plan: {'WAL Bytes':number; 'WAL Records':number; 'WAL FPI':number}}]}>(
      'EXPLAIN (ANALYZE,WAL,TIMING OFF,FORMAT JSON) ' + mailDeliveryClaimSql, [2, null, []]);
    const writes = result!['QUERY PLAN'][0].Plan;
    t.diagnostic(`claim WAL: ${writes['WAL Bytes']} bytes, ${writes['WAL Records']} records, ${writes['WAL FPI']} full-page images`);
    const {rows: updates} = await client.query(`SELECT relname,n_tup_upd::int AS updates,n_tup_hot_upd::int AS hot
      FROM pg_stat_xact_user_tables WHERE relname=ANY($1::text[]) ORDER BY relname`, [tables]);
    assert.deepEqual(updates, [
      {relname:'mail_delivery', updates:2, hot:1},
      {relname:'mail_delivery_head_refreshes', updates:0, hot:0},
      {relname:'mail_delivery_queue_heads', updates:1, hot:0},
    ]);
    const {rows:[schema]} = await client.query(`SELECT
      to_regclass('mail_delivery_queue_heads_waiting') AS waiting_index,
      to_regclass('mail_delivery_age_turn') AS age_sequence,
      to_regclass('mail_delivery_arrival_turn') AS arrival_sequence,
      to_regclass('mail_delivery_dispatch_turn') AS dispatch_sequence,
      to_regprocedure('mail_queue_turn()') AS turn_function,
      to_regprocedure('mail_queue_front(text)') AS front_function,
      to_regprocedure('claim_mail_unlocked_head(text,integer,boolean)') AS old_fallback`);
    assert.deepEqual(schema, {
      waiting_index:null, age_sequence:null, arrival_sequence:null, dispatch_sequence:null,
      turn_function:null, front_function:null, old_fallback:null,
    });
    if (!writes['WAL FPI']) assert.ok(writes['WAL Bytes'] <= 1_178, 'claim exceeded the review baseline of 1 178 WAL bytes');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});
