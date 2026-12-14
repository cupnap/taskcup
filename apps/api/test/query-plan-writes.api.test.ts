// @dataset-cache
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {Pool} from 'pg';
import {cloneTestDatabase, databaseUrl} from './database-templates';
import {crossProjectQueryDataset} from './query-plan-dataset';

const edits = [
  [1, 4_000, "title=title||' · повторная сверка'"],
  [4_001, 8_000, 'assignee_id=CASE WHEN assignee_id IS NULL THEN author_id END'],
  [8_001, 12_000, 'status_id=(SELECT id FROM issue_statuses WHERE project_id=i.project_id AND position=2)'],
  [12_001, 15_000, "labels=array_append(labels,'сверено'),due_date=coalesce(due_date,current_date)+14"],
  [15_001, 16_000, "archived_at=CASE WHEN archived_at IS NULL THEN '2026-10-12T10:00:00Z'::timestamptz END"],
  [16_001, 20_000, 'story_points=coalesce(story_points,0)+2.25'],
] as const;
const dataset = {
  ...crossProjectQueryDataset,
  name: 'tqlmixedwrites',
  sources: [__filename, ...crossProjectQueryDataset.sources],
  async build(pool: Pool) {
    await crossProjectQueryDataset.build(pool);
    await pool.query(`UPDATE issues SET archived_at='2026-10-01T10:00:00Z'
      WHERE project_id=(SELECT id FROM projects WHERE key='NORTH')
        AND number BETWEEN 15001 AND 16000 AND number%2=0`);
  },
};

test('TQL page indexes preserve HOT and WAL across 20,000 mixed issue edits', async t => {
  const url = process.env.DATABASE_URL;
  assert.ok(url && new URL(url).pathname.endsWith('_test'));
  const admin = new Pool({connectionString: url});
  t.after(() => admin.end());

  async function measure(withIndex: boolean) {
    const name = 'taskcup_case_' + randomUUID().replaceAll('-', '');
    await cloneTestDatabase(admin, url!, name, dataset);
    const pool = new Pool({connectionString: databaseUrl(url!, name)});
    try {
      await pool.query('CREATE EXTENSION pg_walinspect');
      if (!withIndex) await pool.query('DROP INDEX query_compact_project_brin');
      const session = await pool.connect();
      try {
        await session.query('CHECKPOINT');
        await session.query("SET transaction_timeout='5min'");
        // Measure the backend that performs the edits. The cluster insert
        // LSN also advances for unrelated autovacuum and checkpoint records.
        // Running the edits inside the explained SELECT includes their
        // AFTER triggers, which execute outside an UPDATE's ModifyTable node.
        await session.query(`CREATE FUNCTION pg_temp.edit_issues(first_number int,last_number int,assignment text)
          RETURNS void LANGUAGE plpgsql AS $$
          DECLARE changed int;
          BEGIN
            EXECUTE 'UPDATE issues i SET ' || assignment ||
              ' WHERE project_id=(SELECT id FROM projects WHERE key=''NORTH'') AND number BETWEEN $1 AND $2'
              USING first_number,last_number;
            GET DIAGNOSTICS changed = ROW_COUNT;
            IF changed <> last_number-first_number+1 THEN
              RAISE EXCEPTION 'Expected % edits, got %', last_number-first_number+1, changed;
            END IF;
          END $$`);
        await session.query('BEGIN');
        const {rows: [start]} = await session.query<{lsn: string}>('SELECT pg_current_wal_insert_lsn() AS lsn');
        let wal = 0;
        for (const [first, last, change] of edits) {
          const {rows: [result]} = await session.query<{'QUERY PLAN': [{Plan: {'WAL Bytes': number}}]}>(`
            EXPLAIN (ANALYZE, WAL, TIMING OFF, SUMMARY OFF, FORMAT JSON)
            SELECT pg_temp.edit_issues($1,$2,$3)`, [first,last,change]);
          wal += result!['QUERY PLAN'][0].Plan['WAL Bytes'];
        }
        const {rows: [end]} = await session.query<{lsn: string}>('SELECT pg_current_wal_insert_lsn() AS lsn');
        const {rows} = await session.query<{relname: string; updated: number; hot: number}>(`
          SELECT relname,n_tup_upd::int AS updated,n_tup_hot_upd::int AS hot
          FROM pg_stat_xact_user_tables
          WHERE relname IN ('issues','query_document_issue_rows','query_documents','query_issue_substrings')
          ORDER BY relname`);
        await session.query('ROLLBACK');
        // The calendar GiST is present in both copies. It chooses between
        // equally good insertion pages randomly, which changes split WAL even
        // for identical edits. Remove those exact records from the comparison
        // while keeping the index maintained and testing HOT with it present.
        await session.query('SELECT pg_switch_wal()');
        const {rows: [calendar]} = await session.query<{bytes: number}>(`
          SELECT coalesce(sum(record_length),0)::int AS bytes
          FROM (
            SELECT DISTINCT start_lsn, record_length
            FROM pg_get_wal_block_info($1,$2,false)
            WHERE resource_manager='Gist'
              AND reldatabase=(SELECT oid FROM pg_database WHERE datname=current_database())
              AND relfilenode=pg_relation_filenode('views_calendar_range')
          ) records`, [start!.lsn, end!.lsn]);
        return {wal, calendarWal: calendar!.bytes, tables: rows};
      } finally {
        session.release(true);
      }
    } finally {
      await pool.end();
      await admin.query('DROP DATABASE ' + name);
    }
  }

  const base = await measure(false);
  const indexed = await measure(true);
  t.diagnostic(JSON.stringify({base, indexed}));
  assert.equal(base.tables.find(table => table.relname === 'issues')?.updated, 20_000);
  assert.deepEqual(indexed.tables, base.tables);
  for (const {wal, calendarWal} of [base, indexed]) {
    assert.ok(Number.isSafeInteger(wal) && wal > calendarWal && calendarWal > 0);
  }
  const extraWal = indexed.wal - indexed.calendarWal - (base.wal - base.calendarWal);
  const walAllowance = 8192;
  assert.ok(extraWal <= walAllowance, `the indexed write generated ${extraWal} extra WAL bytes (budget ${walAllowance})`);
});
