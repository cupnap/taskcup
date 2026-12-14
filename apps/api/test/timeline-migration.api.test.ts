import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';

async function seededBefore(migration: string, check: (pool: Pool) => Promise<void>) {
  const base = new URL(process.env.DATABASE_URL!);
  assert.ok(base.pathname.endsWith('_test'));
  const admin = new Pool({connectionString: base.toString()});
  const name = 'taskcup_timeline_' + randomUUID().replaceAll('-', '');
  base.pathname = '/' + name;
  const pool = new Pool({connectionString: base.toString()});
  try {
    await admin.query('CREATE DATABASE ' + name);
    await migrate(pool, migration);
    await promisify(execFile)('pnpm',['run','seed'], {
      cwd:join(__dirname,'..'),
      env:{...process.env,DATABASE_URL:base.toString(),DEMO_ADMIN_PASSWORD:'test-admin-password',
        DEMO_USER_PASSWORD:'test-user-password'},
    });
    await check(pool);
  } finally {
    await pool.end();
    try {await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');}
    finally {await admin.end();}
  }
}

test('Timeline settings migration keeps seeded projects and preexisting scheduled work', () => seededBefore('3000', async pool => {
  await pool.query(`INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,start_date,due_date)
    SELECT p.id,1,'Сверить график приёмки',t.id,s.id,r.id,p.lead_id,'2027-04-08','2027-04-12'
    FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
    JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
    JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default`);
  const snapshot = async () => (await pool.query(`SELECT p.id,p.key,i.id AS issue_id,i.title,i.start_date,i.due_date
    FROM projects p JOIN issues i ON i.project_id=p.id ORDER BY p.key`)).rows;
  const before = await snapshot();
  assert.deepEqual(before.map(project => project.key), ['MOB','OPS']);
  await migrate(pool);
  assert.deepEqual(await snapshot(), before);
  const {rows} = await pool.query(`SELECT features ? 'timeline' AS switched,timeline_child_scheduling AS mode,
    timeline_settings_version AS version FROM projects ORDER BY key`);
  assert.deepEqual(rows, ['MOB','OPS'].map(() => ({switched:false,mode:'dates',version:0})));
}));

test('A disabled Timeline becomes the timeline project feature and the separate switch is removed', () => seededBefore('3003', async pool => {
  await pool.query(`UPDATE projects SET timeline_enabled=false,timeline_child_scheduling='sprints',
    features=features || '{"backlog":false}'::jsonb WHERE key='MOB'`);
  const read = async () => (await pool.query<{key:string;features:Record<string,boolean>;mode:string}>(
    'SELECT key,features,timeline_child_scheduling AS mode FROM projects ORDER BY key')).rows;
  const [mob, ops] = await read();
  await migrate(pool);
  assert.deepEqual(await read(), [
    {key:'MOB', features:{...mob!.features, backlog:false, timeline:false}, mode:'sprints'},
    {key:'OPS', features:ops!.features, mode:'dates'},
  ]);
  assert.equal('timeline' in ops!.features, false);
  assert.equal((await pool.query(`SELECT FROM information_schema.columns
    WHERE table_name='projects' AND column_name='timeline_enabled'`)).rowCount, 0);
}));
