import type {Pool} from 'pg';
import {readTransactionTimeouts, setTransactionTimeouts} from './transaction-settings';

// A table is stale when it was never analysed, has grown well past its recorded size, or changed by a
// sizeable share of its rows since its last analysis. The checks read the catalogue and the file size,
// not the statistics they are about to refresh.
const stale = `SELECT c.oid::regclass::text AS name FROM pg_class c
  LEFT JOIN pg_stat_user_tables s ON s.relid=c.oid
  WHERE c.oid=ANY($1::regclass[]) AND (c.reltuples<0
    OR pg_relation_size(c.oid)/current_setting('block_size')::bigint>2*c.relpages+128
    OR coalesce(s.n_mod_since_analyze,0)>=greatest(1000,0.1*c.reltuples))`;

// Bulk issue jobs refresh the statistics of the tables they rewrite between portions, so that issue
// reads and writes running beside them keep plans that match the data. Autovacuum may lag far behind a
// job that rewrites hundreds of thousands of rows within a minute.
export async function refreshStaleStatistics(pool: Pool, tables: readonly string[]) {
  if (!tables.length) return [];
  const {rows} = await pool.query<{name: string}>(stale, [tables]);
  if (!rows.length) return [];
  const client = await pool.connect();
  try {
    // ANALYZE samples a bounded number of rows, but a large table can outlast the request limits of the pool.
    const previous = await readTransactionTimeouts(client);
    await setTransactionTimeouts(client, {active: '2min', idle: previous.idle});
    await client.query("SET statement_timeout='2min'");
    try {
      for (const {name} of rows) await client.query('ANALYZE (SKIP_LOCKED) ' + name);
    } finally {
      await client.query('RESET statement_timeout');
      await setTransactionTimeouts(client, previous);
    }
  } finally {
    client.release();
  }
  return rows.map(({name}) => name);
}
