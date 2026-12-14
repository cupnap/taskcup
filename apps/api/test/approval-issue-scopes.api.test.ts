import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Pool} from 'pg';
import {seed} from '../src/seed';
import {createTestServer} from './harness';

test('migration 3998 removes old issue scopes and preserves seeded security levels and other scopes',async t => {
  const secured = (pool: Pool) => pool.query(`
    SELECT i.id,i.title,i.security_level_id FROM issues i JOIN projects p ON p.id=i.project_id
    WHERE p.key='OPS' ORDER BY i.id`).then(({rows}) => rows);
  let before: Awaited<ReturnType<typeof secured>> = [];
  const server = await createTestServer(undefined,undefined,'3998',async pool => {
    const {DEMO_ADMIN_PASSWORD,DEMO_USER_PASSWORD} = process.env;
    process.env.DEMO_ADMIN_PASSWORD = process.env.DEMO_USER_PASSWORD = 'Локальная фикстура переноса уровней';
    try {
      await seed(pool);
    } finally {
      if (DEMO_ADMIN_PASSWORD === undefined) delete process.env.DEMO_ADMIN_PASSWORD;
      else process.env.DEMO_ADMIN_PASSWORD = DEMO_ADMIN_PASSWORD;
      if (DEMO_USER_PASSWORD === undefined) delete process.env.DEMO_USER_PASSWORD;
      else process.env.DEMO_USER_PASSWORD = DEMO_USER_PASSWORD;
    }
    await pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
      SELECT p.id,n,t.id,s.id,r.id,'Проверка смены № '||n,p.lead_id FROM projects p
      JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      CROSS JOIN issue_priorities r CROSS JOIN generate_series(1,2) n WHERE p.key='OPS' AND r.is_default`);
    await pool.query(`WITH level AS (
      INSERT INTO permission_levels(project_id,name,principals)
      SELECT id,'Операционный отдел',ARRAY['role:member'] FROM projects WHERE key='OPS' RETURNING id,project_id
    ) UPDATE issues i SET security_level_id=l.id FROM level l WHERE i.project_id=l.project_id`);
    before = await secured(pool);
    assert.equal(before.length,2);
    assert.equal((await pool.query("SELECT FROM permission_scope_changes WHERE kind='issue'")).rowCount,2);
  });
  t.after(() => server.close());
  assert.deepEqual(await secured(server.db.pool),before);
  assert.equal((await server.db.pool.query("SELECT FROM permission_scope_changes WHERE kind='issue'")).rowCount,0);
  assert.ok((await server.db.pool.query("SELECT FROM permission_scope_changes WHERE kind='project-person'")).rowCount);
});
