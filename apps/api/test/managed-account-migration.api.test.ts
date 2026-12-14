import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes, randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';
import {tokenHash} from '../src/core';
import {createApp} from '../src/bootstrap';
import {response} from './issues-fixture';

async function snapshot(pool: Pool) {
  const users = await pool.query('SELECT id,name,email,active,sysadmin,password_hash FROM users ORDER BY id');
  const projects = await pool.query('SELECT id,key,name,lead_id FROM projects ORDER BY id');
  const members = await pool.query('SELECT project_id,user_id,role FROM project_members ORDER BY project_id,user_id');
  const issues = await pool.query('SELECT id,project_id,number,title,author_id FROM issues ORDER BY id');
  return {users: users.rows, projects: projects.rows, members: members.rows, issues: issues.rows};
}

test('directory migrations preserve the demo seed, saved issue authors, issued cookies and pending site requests', async t => {
  const base = process.env.DATABASE_URL!;
  assert.ok(new URL(base).pathname.endsWith('_test'));
  const database = 'taskcup_accounts_' + randomUUID().replaceAll('-', '');
  const url = new URL(base);
  url.pathname = '/' + database;
  const admin = new Pool({connectionString: base});
  await admin.query('CREATE DATABASE ' + database);
  const pool = new Pool({connectionString: url.toString()});
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  t.after(async () => {
    try {
      await app?.close();
    } finally {
      process.env.DATABASE_URL = base;
      try {
        await pool.end();
        // Allow the server to finish disconnecting sessions during application shutdown.
        await admin.query('DROP DATABASE ' + database);
      } finally {
        await admin.end();
      }
    }
  });
  await migrate(pool, '2650');
  const seedConfig = await readFile(join(__dirname, '../../../seed.env.example'), 'utf8');
  const seed = Object.fromEntries(seedConfig.trim().split('\n').map(row => row.split('=')));
  await promisify(execFile)(process.execPath, ['--import', 'tsx', join(__dirname, '../src/seed.ts')], {
    env: {...process.env, ...seed, DATABASE_URL: url.toString()},
  });
  const {rows: [person]} = await pool.query<{id: string}>("SELECT id FROM users WHERE email='maria@taskcup.test'");
  const secret = randomBytes(32).toString('hex');
  await pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')", [person!.id, tokenHash(secret)]);
  await pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
    SELECT p.id,1,t.id,s.id,r.id,'Перенести настройки личного кабинета',$1 FROM projects p
    JOIN issue_types t ON t.project_id=p.id AND t.is_default
    JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
    CROSS JOIN issue_priorities r WHERE p.key='MOB' AND r.is_default`, [person!.id]);
  const before = await snapshot(pool);
  assert.equal(before.projects.length, 2);
  assert.equal(before.issues.length, 1);
  await migrate(pool,'2657');
  const {rows:[request]} = await pool.query<{id:string}>(`INSERT INTO access_requests(kind,name,email)
    SELECT 'site',name,email FROM users WHERE id=$1 RETURNING id`,[person!.id]);
  const pending = () => pool.query('SELECT * FROM access_requests WHERE id=$1',[request!.id]);
  const {rows: requestsBefore} = await pending();
  assert.equal((await pool.query('SELECT signup FROM sso_policy')).rows[0]?.signup,'closed');
  await migrate(pool);
  assert.deepEqual(await snapshot(pool), before);
  assert.deepEqual((await pending()).rows,requestsBefore);
  const {rows:[registration]} = await pool.query(`SELECT s.signup,p.allow_site_access_requests AS override
    FROM directory_policy p CROSS JOIN sso_policy s`);
  assert.deepEqual(registration,{signup:'closed',override:null});

  process.env.DATABASE_URL = url.toString();
  app = await createApp();
  await app.listen(0, '127.0.0.1');
  const profile = await response<{id: string; emailVisibility: string; profileVisibility: string}>(
    await fetch(await app.getUrl() + '/api/profile', {headers: {cookie: 'taskcup_session=' + secret}}), 200,
  );
  assert.equal(profile.id, person!.id);
  assert.equal(profile.emailVisibility, 'visible');
  assert.equal(profile.profileVisibility, 'public');
  assert.deepEqual(await response(await fetch(await app.getUrl() + '/api/access-requests/availability'),200),{available:false});
});
