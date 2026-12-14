import type {Pool} from 'pg';
import {maintenanceTransaction} from '../src/core/transaction-settings';

type PerfStats = 'stale' | 'fresh';

export function perfStatsModes(defaultMode: PerfStats | 'both' = 'both'): PerfStats[] {
  const mode = process.env.PERF_STATS ?? defaultMode;
  if (mode === 'stale' || mode === 'fresh') return [mode];
  if (mode === 'both') return ['stale', 'fresh'];
  throw Error('PERF_STATS must be stale, fresh or both');
}

export async function disablePerfAutoAnalyze(pool: Pool, tables: readonly string[]) {
  for (const table of tables) await pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
}

export async function analyzePerfTables(pool: Pool, mode: PerfStats, tables: readonly string[]) {
  if (mode === 'fresh')
    await maintenanceTransaction(pool, async client => {
      // Fixture preparation can analyze several large relations in one command.
      await client.query("SET LOCAL statement_timeout='15min'");
      await client.query('ANALYZE ' + tables.join(','));
    });
}
