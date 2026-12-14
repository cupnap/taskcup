import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';

async function snapshot(pool: Pool) {
  const {rows} = await pool.query(`SELECT p.id AS project_id,p.key,p.name,p.lead_id,i.id AS issue_id,
    i.number,i.title,i.type_id,i.status_id,i.assignee_id,i.updated_at
    FROM projects p LEFT JOIN issues i ON i.project_id=p.id ORDER BY p.key,i.number`);
  return rows;
}

test('1800–1802 upgrade a real demo seed and existing issues without adding assignments or component links', async () => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin = new Pool({connectionString: url.toString()});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  url.pathname = '/' + name;
  const pool = new Pool({connectionString: url.toString()});
  try {
    await admin.query('CREATE DATABASE ' + name);
    await migrate(pool, '1800');
    const seed = () => promisify(execFile)('pnpm', ['run', 'seed'], {
      cwd: join(__dirname, '..'), timeout: 15_000,
      env: {...process.env, DATABASE_URL: url.toString(), DEMO_ADMIN_PASSWORD: 'test-admin-password',
        DEMO_USER_PASSWORD: 'test-user-password'},
    });
    await seed();
    await pool.query(
      `INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,assignee_id)
        SELECT p.id,n,'Маршрут курьеров ' || n,t.id,s.id,r.id,p.lead_id,CASE WHEN n=1 THEN p.lead_id END
        FROM projects p CROSS JOIN generate_series(1,2) n
        JOIN issue_types t ON t.project_id=p.id AND t.is_default
        JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
        JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default`,
    );
    const before = await snapshot(pool);
    assert.deepEqual(before.map(row => row.key), ['MOB', 'MOB', 'OPS', 'OPS']);
    await migrate(pool);
    await seed();
    assert.deepEqual(await snapshot(pool), before);
    assert.deepEqual((await pool.query('SELECT component_default_to_lead FROM projects ORDER BY key')).rows,
      [{component_default_to_lead: false}, {component_default_to_lead: false}]);
    assert.deepEqual((await pool.query('SELECT * FROM project_components')).rows, []);
    assert.deepEqual((await pool.query('SELECT * FROM issue_components')).rows, []);
    assert.deepEqual((await pool.query('SELECT * FROM component_transfers')).rows, []);
  } finally {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  }
});
