import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {createTestServer} from './harness';

const snapshot = async (pool: Pool) => (await pool.query(
  `SELECT p.id AS project_id,p.key,p.name,p.lead_id,i.id AS issue_id,i.status_id,i.title,i.updated_at
   FROM projects p LEFT JOIN issues i ON i.project_id=p.id ORDER BY p.key,i.number`,
)).rows;

test('3970 adds the category catalog and preserves the demo seed and preexisting issues', async t => {
  let before: Awaited<ReturnType<typeof snapshot>>;
  const env = Object.fromEntries((await readFile(join(__dirname, '../../../seed.env.example'), 'utf8'))
    .trim().split('\n').map(row => row.split('=')));
  const server = await createTestServer(async () => {
    const legacy = new Pool({connectionString: process.env.DATABASE_URL});
    try {
      assert.equal((await legacy.query("SELECT to_regclass('project_issue_categories') AS relation")).rows[0]?.relation, null);
      await promisify(execFile)(process.execPath, ['--import', 'tsx', join(__dirname, '../src/seed.ts')], {env: {...process.env, ...env}});
      await legacy.query(
        `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
         SELECT p.id,1,t.id,s.id,r.id,'Подготовить документы к отгрузке',p.lead_id
         FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
         JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
         JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default`,
      );
      before = await snapshot(legacy);
      assert.deepEqual(before.map(row => row.key), ['MOB', 'OPS']);
      assert.ok(before.every(row => row.issue_id));
    } finally {
      await legacy.end();
    }
    return createApp();
  }, undefined, '3970');
  t.after(server.close);
  assert.deepEqual(await snapshot(server.db.pool), before!);
  const counts = await server.db.pool.query(`SELECT
    (SELECT count(*)::int FROM project_issue_categories) AS categories,
    (SELECT count(*)::int FROM issue_categories) AS assignments,
    (SELECT count(*)::int FROM category_transfers) AS transfers`);
  assert.deepEqual(counts.rows, [{categories: 0, assignments: 0, transfers: 0}]);
});
