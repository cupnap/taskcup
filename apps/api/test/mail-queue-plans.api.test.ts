import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Pool, PoolClient} from 'pg';
import {migrate} from '../src/migrate';
import {backfillReady} from '../src/core';
import {
  claimMailDelivery, legacyMailClaimSql, mailDeliveryClaimSql, mailQueueOwnersBackfill, mailQueueWorkSql,
} from '../src/modules/mail/delivery-claims';
import {mailQueueOwnerFillPlan, mailQueueOwnerFillSql} from '../src/modules/mail/queue-backfill';
import {backfillFixture} from './backfill-fixture';
import {settleMailHeads} from './fixtures/mail-heads';
import {mailFixture} from './fixtures/mail-test';

type Fixture = Awaited<ReturnType<typeof mailFixture>>;
type PlanNode = {
  'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Rows Removed by Filter'?: number;
  'Actual Rows'?: number; 'Actual Loops'?: number; 'Shared Hit Blocks'?: number; 'Shared Read Blocks'?: number; Plans?: PlanNode[];
};
type Measured = {plan: PlanNode; fetched: number; scanned: number};

const nodes = (plan: PlanNode): PlanNode[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];
const outline = (plan: PlanNode, depth = 0): string[] => [
  `${'  '.repeat(depth)}${plan['Node Type']} ${plan['Index Name'] ?? plan['Relation Name'] ?? ''} rows=${plan['Actual Rows'] ?? 0}` +
  ` loops=${plan['Actual Loops'] ?? 1} removed=${plan['Rows Removed by Filter'] ?? 0}`,
  ...(plan.Plans ?? []).flatMap(child => outline(child, depth + 1)),
];
const buffers = (plan: PlanNode) => (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0);

test('a bulk delivery update compares the transition rows without nested-loop joins', async t => {
  const f = await mailFixture(t);
  await f.db.transaction(async ({client}) => {
    const {rows:[trigger]} = await client.query<{prosrc:string}>(`
      SELECT p.prosrc FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
      WHERE t.tgrelid='mail_delivery'::regclass AND t.tgname='sync_mail_delivery_heads_update'`);
    const select = /FOR affected IN\s+([\s\S]+?)\s+LOOP/.exec(trigger!.prosrc)?.[1];
    assert.ok(select);
    await client.query(`CREATE TEMP TABLE old_rows ON COMMIT DROP AS
      SELECT gen_random_uuid() AS id,'user:'||gen_random_uuid() AS queue_owner,
        (ARRAY['queued','retry','preparing','sent'])[1+n%4] AS state,
        statement_timestamp()+(n%90)*interval '1 minute' AS available_at,
        NULL::uuid AS notice_owner_id,NULL::uuid AS bulk_project_id,n%3=0 AS digest,
        CASE WHEN n%8=0 THEN 'password-reset' END AS security_kind,false AS verify_address
      FROM generate_series(1,20000) n`);
    await client.query('CREATE TEMP TABLE new_rows ON COMMIT DROP AS SELECT * FROM old_rows');
    await client.query("UPDATE new_rows SET state='preparing' WHERE state IN ('queued','retry') AND NOT digest");
    for (const stats of ['stale','fresh']) {
      if (stats==='fresh') await client.query('ANALYZE old_rows,new_rows');
      const {rows:[result]} = await client.query<{'QUERY PLAN':[{Plan:PlanNode}]}>('EXPLAIN (FORMAT JSON) '+select);
      const plan = result!['QUERY PLAN'][0].Plan;
      assert.ok(nodes(plan).some(node=>['Hash Join','Merge Join'].includes(node['Node Type'])),outline(plan).join('\n'));
      assert.ok(!nodes(plan).some(node=>node['Node Type']==='Nested Loop'),outline(plan).join('\n'));
    }
  });
});

// The plan of one statement and the mail_delivery rows its transaction read, including inside functions.
async function measure(client: PoolClient, sql: string, values: unknown[] = [], settings?: string): Promise<Measured> {
  // Earlier statements of this pooled session report their reads lazily: flush them first.
  await client.query('SELECT pg_stat_force_next_flush()');
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout='200ms'");
    if (settings) await client.query(settings);
    const {rows: [row]} = await client.query<{'QUERY PLAN': [{Plan: PlanNode}]}>(
      'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql, values);
    const {rows: [read]} = await client.query<{fetched: string; scanned: string}>(`SELECT idx_tup_fetch::text AS fetched,
      seq_tup_read::text AS scanned FROM pg_stat_xact_user_tables WHERE relname='mail_delivery'`);
    return {plan: row!['QUERY PLAN'][0].Plan, fetched: Number(read!.fetched), scanned: Number(read!.scanned)};
  } finally { await client.query('ROLLBACK'); }
}

function assertIndexed({plan, scanned}: Measured, label: string) {
  const explain = label + '\n' + outline(plan).join('\n');
  assert.equal(scanned, 0, 'mail_delivery was read sequentially: ' + explain);
  for (const node of nodes(plan)) {
    if ((node['Actual Rows'] ?? 0) > 0)
      assert.notEqual(node['Node Type'], 'Sort', 'the statement sorted its input: ' + explain);
    if (node['Relation Name'] === 'mail_delivery')
      assert.equal(node['Rows Removed by Filter'] ?? 0, 0, 'mail_delivery rows were read and discarded: ' + explain);
  }
}

async function people(f: Fixture, group: string, count: number) {
  return (await f.db.pool.query<{id: string}>(`INSERT INTO users(email,name,language)
    SELECT $1||'-'||n||'-'||gen_random_uuid()||'@taskcup.test','Экспедитор № '||n,'ru' FROM generate_series(1,$2) n RETURNING id`,
  [group, count])).rows.map(({id}) => id);
}

// The quota check counts one owner's live leases. With stale statistics the planner used to
// read every live lease through the deadline index; the owner index is the only one that serves it now.
for (const mode of ['stale', 'fresh'] as const) test(`the owner quota reads one owner's leases among 5 000 in flight (${mode} statistics)`, async t => {
  const f = await mailFixture(t);
  const {pool} = f.db;
  for (const table of ['mail_delivery', 'mail_delivery_workers', 'mail_delivery_queue_heads'])
    await pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
  const {rows: [worker]} = await pool.query<{id: string}>(
    "INSERT INTO mail_delivery_workers(id,alive_until) VALUES (gen_random_uuid(),now()+interval '1 hour') RETURNING id");
  const owners = await people(f, 'quota-' + mode, 5_000);
  await pool.query(`INSERT INTO mail_delivery(user_id,test_to,state,lease_id,lease_until,claim_worker_id,attempts)
    SELECT id,'rampa@taskcup.test','preparing',gen_random_uuid(),now()+interval '1 hour',$2,1
    FROM unnest($1::uuid[]) id CROSS JOIN generate_series(1,2)`, [owners, worker!.id]);
  await pool.query(`INSERT INTO mail_delivery(user_id,test_to,available_at)
    SELECT id,'rampa@taskcup.test',now()-interval '1 minute' FROM unnest($1::uuid[]) id`, [owners]);
  await settleMailHeads(pool);
  if (mode === 'fresh') await pool.query('ANALYZE mail_delivery,mail_delivery_workers,mail_delivery_queue_heads');
  const client = await pool.connect();
  try {
    const check = await measure(client, `SELECT mail_owner_occupied('transactional','user:'||$1::uuid,2)`, [owners[2500]]);
    t.diagnostic(`quota check fetched ${check.fetched} rows\n` + outline(check.plan).join('\n'));
    assert.equal(check.scanned, 0);
    assert.ok(check.fetched <= 4, `the quota check of one owner read ${check.fetched} letters in flight`);
    for (const node of nodes(check.plan).filter(node => node['Relation Name'] === 'mail_delivery'))
      assert.equal(node['Index Name'], 'mail_delivery_dispatch_leases');
    // Every due owner is at quota: the claim checks each owner once, reading that owner's leases only.
    const claim = await measure(client, mailDeliveryClaimSql, [2, null, []]);
    t.diagnostic(`claim with 5 000 owners at quota fetched ${claim.fetched} rows`);
    assert.equal(claim.scanned, 0);
    assert.ok(claim.fetched <= 6 * owners.length, `the claim read ${claim.fetched} letters for ${owners.length} owners at quota`);
  } finally { client.release(); }
});

// Upgrade with a realistic queue: a year of delivered history and 20 000 waiting letters
// (tomorrow's digests and a backlog left by an SMTP outage) queued before the owner column existed.
async function upgradeQueue(pool: Pool, allFuture = false) {
  await pool.query('ALTER TABLE mail_delivery SET (autovacuum_enabled=false)');
  const {rows} = await pool.query<{id: string}>(`INSERT INTO users(email,name,language)
    SELECT 'sklad-'||n||'@taskcup.test','Кладовщик № '||n,'ru' FROM generate_series(1,2000) n RETURNING id`);
  const ids = rows.map(({id}) => id);
  await pool.query(`INSERT INTO mail_delivery(user_id,state,attempts,available_at,completed_at)
    SELECT ids[1+n%2000],'sent',1,now()-n*interval '150 seconds',now()-n*interval '150 seconds'
    FROM generate_series(1,200000) n,(SELECT $1::uuid[] ids) s`, [ids]);
  await pool.query(`INSERT INTO mail_delivery(user_id,test_to,available_at)
    SELECT ids[1+n%2000],'Склад <sklad@taskcup.test>',now()+$2::interval+n*interval '100 milliseconds'
    FROM generate_series(1,10000) n,(SELECT $1::uuid[] ids) s`, [ids, allFuture ? '2 days' : '-1 hour']);
  await pool.query(`INSERT INTO mail_delivery(user_id,digest,group_key,available_at)
    SELECT ids[1+n%2000],true,ids[1+n%2000]::text||':daily:'||n,date_trunc('day',now())+interval '1 day 8 hours'
    FROM generate_series(1,10000) n,(SELECT $1::uuid[] ids) s`, [ids]);
}

// Each portion of the background owner fill, the legacy claim and the per-tick work check read
// the letters still without an owner, not every waiting letter the fill already handled.
for (const mode of ['stale', 'fresh'] as const) test(`the owner fill and legacy claim skip filled letters (${mode} statistics)`, async t => {
  const fixture = await backfillFixture(t, '3470', upgradeQueue);
  const {pool} = fixture.db;
  if (mode === 'fresh') await pool.query('ANALYZE mail_delivery');
  const worker = fixture.worker();
  const client = await pool.connect();
  try {
    const first = await measure(client, mailQueueOwnerFillSql(false), [500], mailQueueOwnerFillPlan(false));
    assertIndexed(first, 'fill portion 1');
    for (let portion = 0; portion < 20; portion++) await worker.step();
    const {rows: [progress]} = await pool.query<{legacy: number}>(
      "SELECT count(*)::int AS legacy FROM mail_delivery WHERE state IN ('queued','retry') AND queue_owner IS NULL");
    assert.ok(progress!.legacy > 0 && progress!.legacy <= 10_000, 'the fill must be midway: ' + progress!.legacy + ' letters left');
    const cursor = (await fixture.progress(mailQueueOwnersBackfill))!.last_id;
    assert.ok(cursor, 'the fill keeps its cursor');
    const later = await measure(client, mailQueueOwnerFillSql(true), [500, cursor], mailQueueOwnerFillPlan(false));
    assertIndexed(later, 'fill portion 21');
    t.diagnostic(`fill buffers: portion 1 ${buffers(first.plan)}, portion 21 ${buffers(later.plan)}`);
    assert.ok(buffers(later.plan) <= 2 * buffers(first.plan),
      `portion 21 read ${buffers(later.plan)} buffers against ${buffers(first.plan)} for portion 1`);
    assertIndexed(await measure(client, legacyMailClaimSql, [null]), 'legacy claim during the fill');
    assert.equal(backfillReady(mailQueueOwnersBackfill), false, 'the previous fixture must not publish readiness here');
    await fixture.fill(mailQueueOwnersBackfill, worker);
    assert.equal(backfillReady(mailQueueOwnersBackfill), true);
    assert.ok(await claimMailDelivery(client), 'the queue serves the filled letters');
  } finally { client.release(); }
});

test('the idle poll seeks the legacy index with no heads and zero or one ready letter', async t => {
  const {db:{pool}} = await backfillFixture(t, '3470', pool => upgradeQueue(pool,true));
  const sql = `SELECT ${mailQueueWorkSql()} AS work`;
  assert.equal(backfillReady(mailQueueOwnersBackfill), false);
  assert.match(sql, /queue_owner IS NULL/);
  const client = await pool.connect();
  try {
    for (const mode of ['stale','fresh'] as const) {
      if (mode === 'fresh') await pool.query('ANALYZE mail_delivery,mail_delivery_queue_heads');
      let dueId: string | undefined;
      try {
        for (const ready of [false,true]) {
          if (ready) {
            const update = await client.query<{id:string}>(`UPDATE mail_delivery SET available_at=now()-interval '1 minute'
              WHERE id=(SELECT id FROM mail_delivery WHERE queue_owner IS NULL AND state='queued' ORDER BY available_at,id LIMIT 1)
              RETURNING id`);
            assert.equal(update.rowCount, 1);
            dueId = update.rows[0]!.id;
          }
          assert.equal((await client.query<{work:boolean}>(sql)).rows[0]!.work, ready);
          const check = await measure(client, sql);
          t.diagnostic(`${mode}, ready=${ready}: ${buffers(check.plan)} buffers, ${check.scanned} sequential rows\n${outline(check.plan).join('\n')}`);
          assertIndexed(check, `${mode}, ready=${ready}`);
          assert.ok(nodes(check.plan).some(node => node['Index Name'] === 'mail_delivery_legacy_owner'
            && (node['Actual Loops'] ?? 0) > 0), 'the legacy path actually ran using the legacy index');
          assert.ok(buffers(check.plan) <= 24, 'one idle poll has a bounded buffer budget');
        }
      } finally {
        if (dueId) await client.query("UPDATE mail_delivery SET available_at=now()+interval '2 days' WHERE id=$1", [dueId]);
      }
    }
  } finally { client.release(); }
});

test('enqueue refresh is bounded immediately after the head trigger is installed', async t => {
  await backfillFixture(t, '3481', async pool => {
    await upgradeQueue(pool);
    const {rows:[owner]} = await pool.query<{id:string}>(
      "SELECT id FROM users WHERE email='sklad-1@taskcup.test'");
    await pool.query(`INSERT INTO mail_delivery(user_id,test_to,available_at)
      SELECT $1,'Сверка <sklad@taskcup.test>',now()-interval '1 minute'
      FROM generate_series(1,12500)`, [owner!.id]);
    await migrate(pool, '3486');
    const {rows:[index]} = await pool.query<{valid:boolean}>(`SELECT indisvalid AS valid FROM pg_index
      WHERE indexrelid=to_regclass('mail_delivery_dispatch_ready')`);
    assert.equal(index?.valid ?? false, false, 'the dispatch index build is still pending');
    const client = await pool.connect();
    try {
      for (const mode of ['stale','fresh'] as const) {
        if (mode === 'fresh') await client.query('ANALYZE mail_delivery');
        const refresh = await measure(client, `WITH person AS (
          INSERT INTO users(email,name,language) VALUES ('new-dispatch@taskcup.test','Дежурный экспедитор','ru') RETURNING id
        )
        INSERT INTO mail_delivery(user_id,test_to)
        SELECT id,'Сверка <sklad@taskcup.test>' FROM person`);
        t.diagnostic(`${mode} enqueue before migration 3486: ${refresh.fetched} index rows, ${refresh.scanned} sequential rows`);
        assert.ok(refresh.fetched + refresh.scanned <= 20,
          `enqueue scanned ${refresh.fetched + refresh.scanned} rows to refresh one owner`);
      }
    } finally { client.release(); }
  });
});
