import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';
import {seedPerfIssues} from '../src/seed-perf';
import {completeMigrationBackfills} from './backfill-fixture';

type WriteStats = {wal: bigint; breakdown: Record<string, string>; issuesHot: number; counterWrites: number};

async function titleUpdates(pool: Pool): Promise<WriteStats> {
  const client = await pool.connect();
  try {
    await client.query('SET statement_timeout=0');
    await client.query('SET transaction_timeout=0');
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit=on');
    const {rows: [tx]} = await client.query<{id: string}>('SELECT pg_current_xact_id()::text AS id');
    const {rows: [start]} = await client.query<{lsn: string}>('SELECT pg_current_wal_insert_lsn() AS lsn');
    await client.query(`UPDATE issues SET title=title||' · сверено'
      WHERE project_id=(SELECT id FROM projects WHERE key='WRITE')`);
    const {rows: [end]} = await client.query<{lsn: string; hot: number; writes: number}>(`
      SELECT pg_current_wal_insert_lsn() AS lsn,
        (SELECT n_tup_hot_upd::int FROM pg_stat_xact_user_tables WHERE relname='issues') AS hot,
        (SELECT coalesce(sum(n_tup_ins+n_tup_upd+n_tup_del),0)::int FROM pg_stat_xact_user_tables
          WHERE relname LIKE 'board_issue_count%') AS writes`);
    await client.query('COMMIT');
    // Count this transaction's actual WAL records, including nested trigger
    // writes. The cluster LSN difference includes page headers and other XIDs.
    const {rows: wal} = await client.query<{kind: string; bytes: string}>(`
      SELECT resource_manager || '/' || record_type AS kind,sum(record_length)::bigint AS bytes
      FROM pg_get_wal_records_info($1,$2) WHERE xid=$3::xid GROUP BY 1 ORDER BY 1`,
      [start!.lsn, end!.lsn, tx!.id]);
    return {
      wal: wal.reduce((sum, {bytes}) => sum + BigInt(bytes), 0n),
      breakdown: Object.fromEntries(wal.map(({kind,bytes}) => [kind,bytes])),
      issuesHot: end!.hot, counterWrites: end!.writes,
    };
  } finally {
    await client.query('ROLLBACK');
    client.release(true);
  }
}

test('20,000 title updates preserve the WAL and HOT of the writer without counters', async t => {
  // Upgrade a seeded pre-counter database before cloning it. Both writers
  // must use the same indexes and tuples when measuring the counter triggers.
  const source = new URL(process.env.DATABASE_URL!);
  assert.ok(source.pathname.endsWith('_test'));
  const server = new Pool({connectionString: source.href});
  const suffix = randomUUID().replaceAll('-', '');
  const baseName = 'taskcup_write_base_' + suffix;
  const nextName = 'taskcup_write_head_' + suffix;
  const url = (name: string) => new URL('/' + name, source);
  const connect = (name: string) => new Pool({connectionString: url(name).href, options: '-c transaction_timeout=15min'});
  t.after(async () => {
    await server.query('DROP DATABASE IF EXISTS ' + nextName + ' WITH (FORCE)');
    await server.query('DROP DATABASE IF EXISTS ' + baseName + ' WITH (FORCE)');
    await server.end();
  });
  await server.query('CREATE DATABASE ' + baseName);
  const fixture = connect(baseName);
  try {
    await migrate(fixture, '4149');
    await fixture.query('CREATE EXTENSION pg_walinspect');
    await fixture.query('ALTER TABLE issues SET (autovacuum_enabled=false)');
    await seedPerfIssues(fixture, 'WRITE', 20_000, {analyze: false});
    await migrate(fixture);
    await completeMigrationBackfills(url(baseName), 1000);
    await fixture.query('VACUUM (FREEZE) issues');
  } finally { await fixture.end(); }
  await server.query('CREATE DATABASE ' + nextName + ' TEMPLATE ' + baseName);
  const migrated = connect(nextName);
  const actual = await titleUpdates(migrated).finally(() => migrated.end());
  const control = connect(baseName);
  const base = await control.query(`
    ALTER TABLE issues DISABLE TRIGGER board_count_stage_update;
    ALTER TABLE issues DISABLE TRIGGER board_count_update;
  `).then(() => titleUpdates(control)).finally(() => control.end());
  t.diagnostic('base WAL=' + base.wal + ' HOT=' + base.issuesHot + ', counters WAL=' + actual.wal + ' HOT=' + actual.issuesHot);
  assert.ok(base.wal > 0n && actual.wal > 0n, 'writer transactions must have recorded WAL');
  assert.equal(actual.counterWrites, 0, 'title updates rewrote counter rows');
  // The heap may prune unrelated tuples opportunistically when visiting a page.
  // Compare writer records independently of that cleanup and report total WAL above.
  const writerWal = ({wal, breakdown}: WriteStats) => wal - BigInt(breakdown['Heap2/PRUNE_ON_ACCESS'] ?? '0');
  // GIN fast-update lists flush at different points in the two copies: over five runs the base alone
  // wrote 207.3–209.3 MB (0.96% spread) while the counter tables write no WAL. Allow that spread.
  assert.ok(writerWal(actual) * 100n <= writerWal(base) * 101n, 'title updates generated more writer WAL with counters ' +
    JSON.stringify({base: base.breakdown, counters: actual.breakdown}));
  assert.ok(actual.issuesHot >= base.issuesHot, 'title updates reduced HOT');
});
