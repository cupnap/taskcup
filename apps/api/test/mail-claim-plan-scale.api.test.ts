import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {PoolClient} from 'pg';
import {claimMailDelivery, mailDeliveryClaimSql} from '../src/modules/mail/delivery-claims';
import {settleMailHeads} from './fixtures/mail-heads';
import {mailFixture} from './fixtures/mail-test';

type Fixture = Awaited<ReturnType<typeof mailFixture>>;
type PlanNode = {
  'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string;
  'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number; Plans?: PlanNode[];
};
const queueTables = new Set(['mail_delivery', 'mail_delivery_queue_heads']);
const tables = 'mail_delivery,mail_delivery_queue_heads,mail_delivery_workers,users';
// Rows a claim may touch on either queue table: the delivery window, the contention prefix and a few lookups.
const touchedBudget = 200;

function nodes(plan: PlanNode): PlanNode[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

async function people(f: Fixture, prefix: string, count: number) {
  return (await f.db.pool.query<{id: string}>(`INSERT INTO users(email,name,language,time_zone)
    SELECT $1||'-'||n||'-'||gen_random_uuid()||'@taskcup.test','Получатель '||$1||' '||n,'ru','Europe/Athens'
    FROM generate_series(1,$2) n RETURNING id`, [prefix, count])).rows.map(({id}) => id);
}

// Owners that are not due: tomorrow's daily digests and retries after an SMTP failure.
async function waitingOwners(f: Fixture, count: number) {
  await f.db.pool.query(`INSERT INTO mail_delivery(user_id,digest,group_key,available_at)
    SELECT id,true,id::text||':daily:tomorrow',date_trunc('day',now())+interval '1 day 8 hours' FROM unnest($1::uuid[]) id`,
  [await people(f, 'digest', count / 2)]);
  await f.db.pool.query(`INSERT INTO mail_delivery(user_id,test_to,state,attempts,last_error,available_at)
    SELECT id,'archive@taskcup.test','retry',1,'SMTP_UNAVAILABLE',now()+(5+n%20)*interval '1 minute'
    FROM unnest($1::uuid[]) WITH ORDINALITY r(id,n)`, [await people(f, 'retry', count / 2)]);
}

type TableReads = {relname: string; seq_tup_read: string; idx_tup_fetch: string};

// The plan of one claim and the rows its transaction read from the queue tables, including inside functions.
async function claimPlan(client: PoolClient) {
  // Earlier statements of this pooled session report their reads lazily: flush them, so the counters
  // read below belong to the claim alone.
  await client.query('SELECT pg_stat_force_next_flush()');
  await client.query('BEGIN');
  try {
    // Waiting for a lock would fail the statement instead of hanging the test.
    await client.query("SET LOCAL lock_timeout='200ms'");
    const {rows: [row]} = await client.query<{'QUERY PLAN': [{Plan: PlanNode}]}>(
      'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + mailDeliveryClaimSql, [2, null, []]);
    const {rows: reads} = await client.query<TableReads>(`SELECT relname,seq_tup_read::text,idx_tup_fetch::text
      FROM pg_stat_xact_user_tables WHERE relname=ANY($1::text[])`, [[...queueTables]]);
    return {plan: row!['QUERY PLAN'][0].Plan, reads};
  } finally { await client.query('ROLLBACK'); }
}

function outline(plan: PlanNode, depth = 0): string[] {
  const rows = (plan['Actual Rows'] ?? 0) * (plan['Actual Loops'] ?? 1);
  const line = `${'  '.repeat(depth)}${plan['Node Type']} ${plan['Index Name'] ?? plan['Relation Name'] ?? ''} rows=${rows}` +
    ` loops=${plan['Actual Loops'] ?? 1} removed=${plan['Rows Removed by Filter'] ?? 0}`;
  return [line, ...(plan.Plans ?? []).flatMap(child => outline(child, depth + 1))];
}

function assertBounded({plan, reads}: Awaited<ReturnType<typeof claimPlan>>, label: string) {
  try {
    const executed = nodes(plan).filter(node => queueTables.has(node['Relation Name'] ?? '') && (node['Actual Loops'] ?? 1) > 0);
    for (const node of executed)
      assert.notEqual(node['Node Type'], 'Seq Scan', `${label}: sequential scan of ${node['Relation Name']}`);
    for (const {relname, seq_tup_read, idx_tup_fetch} of reads) {
      assert.equal(Number(seq_tup_read), 0, `${label}: ${relname} was read sequentially`);
      assert.ok(Number(idx_tup_fetch) <= touchedBudget, `${label}: the claim fetched ${idx_tup_fetch} rows of ${relname}`);
    }
    const claimed = nodes(plan).find(node => node['Node Type'] === 'ModifyTable');
    assert.equal(claimed?.['Actual Rows'], 1, `${label}: the claim did not take a letter`);
  } catch (error) {
    throw new Error((error as Error).message + '\n' + outline(plan).join('\n'), {cause: error});
  }
}

for (const mode of ['stale', 'fresh'] as const) {
  test(`the claim reads only due heads next to 10 000 owners due later (${mode} statistics)`, async t => {
    const f = await mailFixture(t);
    for (const table of tables.split(',')) await f.db.pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
    await waitingOwners(f, 10_000);
    await f.db.pool.query(`INSERT INTO mail_delivery(user_id,test_to,available_at)
      SELECT id,'sklad@taskcup.test',now()-n*interval '1 second' FROM unnest($1::uuid[]) WITH ORDINALITY o(id,n)`,
    [await people(f, 'due', 30)]);
    await settleMailHeads(f.db.pool);
    if (mode === 'fresh') await f.db.pool.query('ANALYZE ' + tables);
    const client = await f.db.pool.connect();
    try {
      assert.ok(await claimMailDelivery(client), 'the wake and claim took no letter');
      assertBounded(await claimPlan(client), mode + ' future heads');
    } finally { client.release(); }
  });

  test(`a claim passes a row-locked head without waiting and without scanning the due owners (${mode} statistics)`, async t => {
    const f = await mailFixture(t);
    for (const table of tables.split(',')) await f.db.pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
    await waitingOwners(f, 4_000);
    await f.db.pool.query(`INSERT INTO mail_delivery(user_id,test_to,available_at)
      SELECT id,'sklad@taskcup.test',now()-(1+n%300)*interval '1 second'
      FROM unnest($1::uuid[]) WITH ORDINALITY o(id,n) CROSS JOIN generate_series(1,2)`, [await people(f, 'due', 3_000)]);
    await settleMailHeads(f.db.pool);
    if (mode === 'fresh') await f.db.pool.query('ANALYZE ' + tables);
    const client = await f.db.pool.connect();
    const holder = await f.db.pool.connect();
    try {
      for (const held of ['letter', 'head row'] as const) {
        const {rows: [front]} = await client.query<{lane: string; queue_owner: string; delivery_id: string}>(`SELECT lane,queue_owner,delivery_id
          FROM mail_delivery_queue_heads WHERE lane='transactional' AND due ORDER BY due_since,queue_owner LIMIT 1`);
        await holder.query('BEGIN');
        try {
          if (held === 'letter') await holder.query('SELECT FROM mail_delivery WHERE id=$1 FOR UPDATE', [front!.delivery_id]);
          else await holder.query('SELECT FROM mail_delivery_queue_heads WHERE lane=$1 AND queue_owner=$2 FOR UPDATE',
            [front!.lane, front!.queue_owner]);
          assertBounded(await claimPlan(client), `${mode}, held ${held}`);
          const job = await claimMailDelivery<{id: string}>(client);
          assert.ok(job && job.id !== front!.delivery_id, `${mode}, held ${held}: the claim took the held letter`);
          await client.query("UPDATE mail_delivery SET state='sent',completed_at=now() WHERE id=$1", [job.id]);
        } finally { await holder.query('ROLLBACK'); }
      }
    } finally {
      client.release();
      holder.release();
    }
  });
}
