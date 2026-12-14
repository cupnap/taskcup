import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';
import {completeMigrationBackfills} from './backfill-fixture';

const snapshot = async (pool: Pool) => (await pool.query(
  `SELECT p.key,p.id AS project_id,i.id,i.number,i.title,i.parent_id,i.type_id,i.status_id,i.assignee_id,i.updated_at
    FROM projects p LEFT JOIN issues i ON i.project_id=p.id ORDER BY p.key,i.number`,
)).rows;

test('3150–3154 preserve a real demo seed, legacy levels and parent chains', async () => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin = new Pool({connectionString: url.toString()});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-','');
  url.pathname = '/' + name;
  const pool = new Pool({connectionString: url.toString()});
  try {
    await admin.query('CREATE DATABASE ' + name);
    await migrate(pool,'3150');
    const seed = () => promisify(execFile)('pnpm',['run','seed'],{
      cwd: join(__dirname,'..'), timeout: 15_000,
      env: {...process.env,DATABASE_URL:url.toString(),DEMO_ADMIN_PASSWORD:'test-admin-password',
        DEMO_USER_PASSWORD:'test-user-password'},
    });
    await seed();
    for (const [number, kind] of [[1,'epic'],[2,'standard'],[3,'subtask']] as const) {
      await pool.query(
        `INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,parent_id)
         SELECT p.id,$1::int,'Документы отправки ' || $1::int,t.id,s.id,r.id,p.lead_id,
           (SELECT id FROM issues WHERE project_id=p.id AND number=$1::int-1)
         FROM projects p JOIN issue_types t ON t.project_id=p.id
         JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
         JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default
         WHERE ($2='epic' AND t.epic OR $2='subtask' AND t.subtask OR $2='standard' AND t.is_default)`,
        [number,kind],
      );
    }
    const prior = await snapshot(pool);
    assert.deepEqual(prior.map(row => row.key), ['MOB','MOB','MOB','OPS','OPS','OPS']);
    await migrate(pool);
    const hierarchyConstraints = async () => (await pool.query(
      `SELECT conname AS name,convalidated AS validated FROM pg_constraint WHERE conrelid='issues'::regclass
       AND conname IN ('issues_parent_id_fkey','issues_team_id_fkey') ORDER BY conname`,
    )).rows;
    assert.deepEqual(await hierarchyConstraints(), [
      {name: 'issues_parent_id_fkey', validated: false},
      {name: 'issues_team_id_fkey', validated: false},
    ]);
    await assert.rejects(pool.query(
      'UPDATE issues SET team_id=$1 WHERE id=$2', [randomUUID(), prior[0].id],
    ), {code: '23503', constraint: 'issues_team_id_fkey'});
    await completeMigrationBackfills(url);
    assert.deepEqual(await hierarchyConstraints(), [
      {name: 'issues_parent_id_fkey', validated: true},
      {name: 'issues_team_id_fkey', validated: true},
    ]);
    await seed();
    assert.deepEqual(await snapshot(pool),prior);
    const {rows} = await pool.query(
      `SELECT t.hierarchy_level AS level,i.team_id FROM issues i JOIN issue_types t ON t.id=i.type_id
       ORDER BY i.project_id,i.number`,
    );
    assert.deepEqual(rows,[1,0,-1,1,0,-1].map(level => ({level,team_id:null})));
    assert.equal((await pool.query('SELECT id FROM teams')).rowCount,0);
    assert.equal((await pool.query('SELECT id FROM issue_parent_removals')).rowCount,0);
  } finally {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  }
});
