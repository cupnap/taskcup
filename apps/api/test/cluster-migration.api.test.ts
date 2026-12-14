import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { createApp } from '../src/bootstrap';
import { migrate } from '../src/migrate';
import { seed } from '../src/seed';
import { createTestServer } from './harness';
import { response } from './issues-fixture';

const snapshotSql = `SELECT
  (SELECT jsonb_agg(to_jsonb(u) ORDER BY id) FROM users u) AS users,
  (SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM projects p) AS projects,
  (SELECT jsonb_agg(to_jsonb(m) ORDER BY project_id,user_id) FROM project_members m) AS memberships,
  (SELECT jsonb_agg(to_jsonb(i) ORDER BY id) FROM issues i) AS issues`;

test('cluster migration preserves existing seeded users, projects, memberships and issues across concurrent migrators', async t => {
  const keys = ['DEMO_ADMIN_PASSWORD','DEMO_USER_PASSWORD'] as const;
  const previous = keys.map(key=>process.env[key]);
  for (const key of keys) process.env[key] = randomBytes(24).toString('base64url');
  const server = await createTestServer(async ()=>{
    const pool = new Pool({connectionString:process.env.DATABASE_URL});
    try {
      await seed(pool);
      const created = await pool.query(`INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id)
        SELECT p.id,1,'Проверить открытые заявки до обновления',t.id,s.id,priority.id,p.lead_id
        FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
        JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
        CROSS JOIN issue_priorities priority WHERE p.key='MOB' AND priority.is_default`);
      assert.equal(created.rowCount,1);
      const saved = (await pool.query(snapshotSql)).rows[0];
      await assert.rejects(pool.query('SELECT state FROM cluster_nodes'),{code:'42P01'});
      // Compare across the cluster release before unrelated later packages add columns.
      await Promise.all([migrate(pool,'3754'),migrate(pool,'3754')]);
      assert.deepEqual((await pool.query(snapshotSql)).rows[0],saved);
    } finally {
      await pool.end();
      for (const [index,key] of keys.entries()) {
        const original = previous[index];
        if (original===undefined) delete process.env[key];
        else process.env[key] = original;
      }
    }
    return createApp();
  },undefined,'3750');
  t.after(()=>server.close());
  const nodes = await server.db.pool.query('SELECT state FROM cluster_nodes');
  assert.deepEqual(nodes.rows,[{state:'ready'}]);
  await response(await fetch(server.base+'/health/ready'),200);
});
