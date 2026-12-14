import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

// Run with the production image's own migrations, dependencies and project seed.
const require = createRequire('/app/apps/api/dist/seed-perf.js');
const { Pool } = require('pg');
const { seedPerfIssues } = require('./seed-perf.js');
const connection = new URL(process.env.DATABASE_URL);
const statsMode = process.env.TASKCUP_LOAD_STATS ?? 'fresh';
const userCount = Number(process.env.TASKCUP_LOAD_VUS ?? 200);
const issueCount = 200_000;
const key = 'LOADING';
const fixtureTables = [
  'issues', 'query_documents', 'query_document_issue_rows', 'projects', 'project_members',
  'users', 'sessions', 'issue_types', 'issue_statuses', 'issue_priorities',
];
assert.equal(connection.hostname, 'database', 'Only the disposable database is allowed');
assert.equal(connection.pathname, '/taskcup');
assert.equal(process.env.APP_ORIGIN, 'https://edge:8443');
assert.ok(['fresh', 'stale'].includes(statsMode), 'TASKCUP_LOAD_STATS must be fresh or stale');
assert.ok(Number.isInteger(userCount) && userCount > 0, 'TASKCUP_LOAD_VUS must be a positive integer');

const pool = new Pool({ connectionString: connection.href });
try {
  const { rows: [database] } = await pool.query(`SELECT
    NOT EXISTS (SELECT FROM users WHERE NOT anonymous_author) AND NOT EXISTS (SELECT FROM projects) AS empty`);
  assert.equal(database.empty, true, 'Load seeding requires a freshly migrated database');
  // Keep stale planner statistics stale throughout the measured interval.
  for (const table of fixtureTables) await pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
  const { id: projectId } = await seedPerfIssues(pool, key, issueCount, { analyze: false });
  const accounts = Array.from({ length: userCount }, (_, i) => ({
    id: randomUUID(),
    email: `shift-${i + 1}@example.test`,
    name: `Дежурный диспетчер ${i + 1}`,
    session: randomBytes(32).toString('hex'),
  }));
  const credentials = JSON.stringify(accounts.map(({ id, email, name, session }) => ({
    id, email, name, hash: createHash('sha256').update(session).digest('hex'),
  })));
  const result = await pool.query(`WITH people AS (
      INSERT INTO users(id,email,name)
      SELECT id,email,name FROM jsonb_to_recordset($1::jsonb) AS u(id uuid,email text,name text)
      RETURNING id
    ), members AS (
      INSERT INTO project_members(project_id,user_id,role) SELECT $2,id,'viewer' FROM people RETURNING user_id
    )
    INSERT INTO sessions(user_id,token_hash,expires_at)
    SELECT m.user_id,c.hash,statement_timestamp()+interval '2 hours'
    FROM members m JOIN jsonb_to_recordset($1::jsonb) AS c(id uuid,hash text) ON c.id=m.user_id`, [credentials, projectId]);
  assert.equal(result.rowCount, userCount);
  if (statsMode === 'fresh') await pool.query('ANALYZE');
  const { rows: [volume] } = await pool.query(`SELECT
    (SELECT count(*)::int FROM issues WHERE project_id=$1) AS issues,
    (SELECT reltuples::int FROM pg_class WHERE oid='issues'::regclass) AS issue_estimate,
    (SELECT reltuples::int FROM pg_class WHERE oid='query_documents'::regclass) AS search_estimate`, [projectId]);
  assert.equal(volume.issues, issueCount);
  for (const estimate of [volume.issue_estimate, volume.search_estimate])
    assert.ok(statsMode === 'fresh' ? estimate >= issueCount * 0.95 : estimate < issueCount * 0.01,
      `Unexpected planner statistics in ${statsMode} mode: ${estimate}`);
  await writeFile('/load/fixture.json', JSON.stringify({
    projectId, key, issueCount, statsMode, sessions: accounts.map(account => account.session),
  }), { mode: 0o600, flag: 'wx' });
  console.log(`Seeded ${volume.issues} issues, ${userCount} authenticated users, statistics=${statsMode}, estimated rows: issues=${volume.issue_estimate}, search=${volume.search_estimate}`);
} finally {
  await pool.end();
}
