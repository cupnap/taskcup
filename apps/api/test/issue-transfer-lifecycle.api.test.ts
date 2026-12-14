import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {IssueTransferWorker} from '../src/core/issue-transfer';
import {createTestServer} from './harness';

test('repeated transfer startup owns one in-flight poll and shutdown waits for its database connection', async t => {
  const server = await createTestServer();
  t.after(() => server.close());
  const {pool} = server.db;
  const table = 'integration_transfer_polls';
  await pool.query('CREATE TABLE integration_transfer_polls(state text,ready_at timestamptz)');
  const blocker = await pool.connect();
  const worker = new IssueTransferWorker(server.db, {table, touches: [], lock: table, errorCode: 'TRANSFER_TEST', moveBatch: async () => []});
  const polls = async () => (await pool.query<{n: number}>(
    `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database()
       AND query LIKE 'SELECT %FROM integration_transfer_polls j WHERE%' AND wait_event_type='Lock'`,
  )).rows[0]!.n;
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE integration_transfer_polls IN ACCESS EXCLUSIVE MODE');
    worker.onApplicationBootstrap();
    worker.onApplicationBootstrap();
    const deadline = performance.now() + 3000;
    while (performance.now() < deadline && !(await polls())) await delay(10);
    await delay(80);
    assert.equal(await polls(), 1, 'only one worker poll owns a connection');
    let stopped = false;
    const drained = worker.onModuleDestroy().then(() => { stopped = true; });
    await delay(20);
    assert.equal(stopped, false);
    await blocker.query('COMMIT');
    await drained;
    assert.equal(stopped, true);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await worker.onModuleDestroy();
  }
});
