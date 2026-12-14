import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseError, type Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {Database, EventBus} from '../src/core';
import {Backfills} from '../src/core/backfills';
import {createTestServer} from './harness';

// Like the worker loop, a portion that meets a lock (the NOWAIT schema stages, the 300 ms lock timeout)
// is tried again on the next poll instead of failing the drain.
export async function drainBackfills(worker: Backfills, limit = 100) {
  for (let portion = 0; portion < limit; portion++) {
    try {
      if (!await worker.step()) return;
    } catch (error) {
      if (!(error instanceof DatabaseError) || error.code !== '55P03') throw error;
      await delay(20);
    }
  }
  assert.fail('backfills did not finish on the migration fixture');
}

export async function createAppWithPausedBackfills() {
  const app = await createApp();
  await app.get(Backfills).onModuleDestroy();
  return app;
}

export async function completeMigrationBackfills(url: URL, limit = 100) {
  const original = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url.href;
  const db = new Database(new EventBus());
  if (original === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = original;
  try {
    await drainBackfills(new Backfills(db), limit);
  } finally {
    await db.onApplicationShutdown();
  }
}

export async function backfillFixture(t: TestContext, before: string, seed: (pool: Pool) => Promise<void>) {
  // Drive portions explicitly so API assertions can run at each stage.
  const server = await createTestServer(createAppWithPausedBackfills, undefined, before, seed);
  t.after(() => server.close());
  const progress = async (name: string) => (await server.db.pool.query<{last_id: string | null; completed: boolean}>(
    'SELECT last_id,completed_at IS NOT NULL AS completed FROM core_backfills WHERE name=$1', [name],
  )).rows[0];
  return {
    ...server, progress,
    worker: () => new Backfills(server.db),
    async fill(name: string, worker: Backfills) {
      for (let portion = 0; portion < 100; portion++) {
        await worker.step();
        const state = await progress(name);
        assert.ok(state, 'missing backfill ' + name);
        if (state.completed) {
          await worker.step(); // The worker observes the committed completion on its next poll.
          return;
        }
      }
      assert.fail('backfill did not finish: ' + name);
    },
  };
}
