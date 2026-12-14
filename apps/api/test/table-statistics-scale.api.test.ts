import assert from 'node:assert/strict';
import {test} from 'node:test';
import {refreshStaleStatistics} from '../src/core/table-statistics';
import {createTestServer} from './harness';

test('bulk jobs analyse only tables that were never analysed or changed by a large share since', async t => {
  const server = await createTestServer();
  t.after(() => server.close());
  const {pool} = server.db;
  // Flush this write before another session checks whether ANALYZE is due.
  const writer = await pool.connect();
  const write = async (sql: string) => {
    await writer.query(sql);
    await writer.query('SELECT pg_stat_force_next_flush()');
  };
  try {
    await pool.query('CREATE TABLE transfer_statistics_probe(id integer PRIMARY KEY, note text) WITH (autovacuum_enabled=false)');
    await write("INSERT INTO transfer_statistics_probe SELECT n,'накладная '||n FROM generate_series(1,20000) n");

    assert.deepEqual(await refreshStaleStatistics(pool, ['transfer_statistics_probe']), ['transfer_statistics_probe']);
    assert.ok((await pool.query<{reltuples: number}>(
      "SELECT reltuples FROM pg_class WHERE relname='transfer_statistics_probe'",
    )).rows[0]!.reltuples > 19_000);

    await write('UPDATE transfer_statistics_probe SET note=note WHERE id<=500');
    assert.deepEqual(await refreshStaleStatistics(pool, ['transfer_statistics_probe']), []);

    await write('UPDATE transfer_statistics_probe SET note=note WHERE id<=5000');
    assert.deepEqual(await refreshStaleStatistics(pool, ['transfer_statistics_probe']), ['transfer_statistics_probe']);
    assert.deepEqual(await refreshStaleStatistics(pool, []), []);
  } finally {
    writer.release();
  }
});
