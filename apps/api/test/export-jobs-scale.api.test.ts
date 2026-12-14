import assert from 'node:assert/strict';
import test from 'node:test';
import {seedPerfIssues} from '../src/seed-perf';
import {exportJobsPath as jobs} from './export-job-fixture';
import {issueFixture, rejected} from './issues-fixture';

test('an oversized all-fields CSV is rejected at enqueue with no staged job', async t => {
  const f = await issueFixture(t);
  await seedPerfIssues(f.db.pool, 'BULKA', 4000, {analyze: true});
  await f.db.pool.query("INSERT INTO project_members SELECT id,$1,'viewer' FROM projects WHERE key='BULKA'", [f.viewer.id]);
  const client = await f.db.pool.connect();
  try {
    await client.query("SELECT set_config('transaction_timeout','60s',false),set_config('statement_timeout','60s',false)");
    await client.query("UPDATE issues SET description='Накладная склада № 4 ' || repeat('…', 24000) WHERE project_id=(SELECT id FROM projects WHERE key='BULKA')");
  } finally {
    client.release(true);
  }
  await rejected(await f.request(f.viewer, jobs, 'POST', {format: 'csv', fields: 'all', q: 'project = BULKA'}), 422, 'EXPORT_FILE_LIMIT');
  assert.equal((await f.db.pool.query('SELECT FROM issue_export_jobs')).rowCount, 0);
});
