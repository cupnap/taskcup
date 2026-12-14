import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { Pool, type PoolClient } from 'pg';
import { seedPerfIssues } from '../src/seed-perf';
import type { TestDataset } from './harness';
import { disablePerfAutoAnalyze } from './perf-stats';

export const perfSources = [__filename, resolve(__dirname, '../src/seed-perf.ts'), resolve(__dirname, 'perf-stats.ts')];
// Seed statements over large sets write at most this many rows each, far inside the 60 s transaction limit.
export const seedPortion = 20_000;

// Seeds written inside a test run in their own sessions, which alone get a limit longer than the
// application's 10 s and the database's 60 s.
export function seedPool(connectionString = process.env.DATABASE_URL) {
  return new Pool({connectionString, options: '-c transaction_timeout=15min'});
}

// One seed transaction inside a test run, in a seed session with the longer limit.
export async function seedTransaction(work: (tx: {client: PoolClient}) => Promise<void>) {
  const pool = seedPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await work({client});
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

// Clones keep the template's state right after the bulk insert: no ANALYZE, autovacuum off.
export function perfIssues(key: string, count: number, batchSize = count): TestDataset {
  return {
    name: key.toLowerCase() + count + (batchSize === count ? '' : 'b' + batchSize),
    sources: perfSources,
    async build(pool: Pool) {
      await disablePerfAutoAnalyze(pool, ['issues']);
      // A large fixture may outlast the ordinary transaction deadline.
      // Extend only the seed connection before BEGIN, then discard it.
      const seed = new Pool({connectionString:pool.options.connectionString,max:1});
      try {
        await seed.query("SET transaction_timeout='5min'");
        for (let total = Math.min(batchSize,count); ; total = Math.min(total+batchSize,count)) {
          await seedPerfIssues(seed, key, total, {analyze: false});
          if (total === count) break;
        }
      } finally {
        await seed.end();
      }
    },
  };
}

export async function perfProject(pool: Pool, key: string) {
  const {rows: [project]} = await pool.query<{id: string; ownerId: string; lastNumber: number}>(
    `SELECT p.id, p.lead_id AS "ownerId", c.last_number AS "lastNumber"
     FROM projects p JOIN issue_counters c ON c.project_id=p.id WHERE p.key=$1`, [key],
  );
  assert.ok(project, 'The performance dataset has no project ' + key);
  return {...project, key};
}
