import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Pool} from 'pg';
import {createTestServer} from './harness';

test('a failed app factory restores the test environment and drops its database', async () => {
  const keys = ['DATABASE_URL', 'APP_ORIGIN', 'TASKCUP_SETUP_CODE'];
  const environment = () => keys.map(key => process.env[key]);
  const original = environment();
  const failure = new Error('test app factory failed');
  let database: string | undefined;
  await assert.rejects(createTestServer(async () => {
    database = new URL(process.env.DATABASE_URL!).pathname.slice(1);
    throw failure;
  }), failure);
  assert.deepEqual(environment(), original);
  assert.match(database!, /^taskcup_case_/);
  const admin = new Pool({connectionString: original[0]});
  try {
    assert.equal((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [database])).rowCount, 0);
  } finally {
    await admin.end();
  }
});
