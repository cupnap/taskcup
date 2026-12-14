import assert from 'node:assert/strict';
import {test} from 'node:test';
import {IssueTransferWorker} from '../src/core/issue-transfer';
import {createTestServer} from './harness';

test('every bulk transfer job declares tables that exist', async t => {
  const server = await createTestServer();
  t.after(() => server.close());
  const tables = IssueTransferWorker.touchedTables();
  assert.ok(tables.length >= 10, 'the application created the transfer jobs');
  const {rows} = await server.db.pool.query<{name: string}>(
    'SELECT name FROM unnest($1::text[]) name WHERE to_regclass(name) IS NULL', [tables],
  );
  assert.deepEqual(rows, []);
});
