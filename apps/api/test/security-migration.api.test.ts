import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {randomBytes} from 'node:crypto';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {tokenHash} from '../src/core';
import {migrate} from '../src/migrate';
import {createTestServer} from './harness';

const seedConfig = join(__dirname,'../../../seed.env.example');
const identity = 'maria@taskcup.test';
const secret = randomBytes(32).toString('hex');
const cookie = 'taskcup_session=' + secret;

async function snapshot(pool: Pool) {
  const users = await pool.query('SELECT id,name,email,password_hash,active,sysadmin FROM users ORDER BY id');
  const projects = await pool.query('SELECT * FROM projects ORDER BY id');
  const issue = await pool.query('SELECT * FROM issues ORDER BY id');
  const members = await pool.query('SELECT * FROM project_members ORDER BY project_id,user_id');
  return {users:users.rows,projects:projects.rows,members:members.rows,issue:issue.rows};
}

test('account security migration preserves the demo seed, issue data and existing sessions', async t => {
  let before: Awaited<ReturnType<typeof snapshot>> | undefined;
  let previousExpiry: Date | undefined;
  const env = Object.fromEntries(
    (await readFile(seedConfig, 'utf8')).trim().split('\n').map(row => row.split('=')),
  );
  const {db,base,close} = await createTestServer(async () => {
    const legacy = new Pool({connectionString: process.env.DATABASE_URL});
    try {
      await migrate(legacy, '1600');
      await promisify(execFile)(process.execPath, ['--import','tsx',join(__dirname,'../src/seed.ts')], {
        env:{...process.env,...env},
      });
      const user = (await legacy.query<{id:string}>('SELECT id FROM users WHERE email=$1',[identity])).rows[0]!;
      await legacy.query(`
        INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
        SELECT p.id,1,t.id,s.id,r.id,'Проверить существующую задачу',$1 FROM projects p
        JOIN issue_types t ON t.project_id=p.id AND t.is_default
        JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
        CROSS JOIN issue_priorities r WHERE p.key='MOB' AND r.is_default`, [user.id]);
      previousExpiry = (await legacy.query<{expires_at:Date}>(`
        INSERT INTO sessions(user_id,token_hash,expires_at)
        VALUES($1,$2,statement_timestamp()+interval '3 days') RETURNING expires_at`,
      [user.id,tokenHash(secret)])).rows[0]!.expires_at;
      before = await snapshot(legacy);
      assert.equal(before.users.length,4);
      assert.equal(before.projects.length,2);
      assert.equal(before.issue.length,1);
    } finally {
      await legacy.end();
    }
    return createApp();
  });
  t.after(close);
  assert.deepEqual(await snapshot(db.pool), before);
  const profile = await fetch(base+'/profile',{headers:{cookie}});
  assert.equal(profile.status,200,await profile.clone().text());
  assert.equal((await profile.json() as {email:string}).email,identity);
  const sessions = await fetch(base+'/profile/sessions',{headers:{cookie}});
  assert.equal(sessions.status,200,await sessions.clone().text());
  const page = await sessions.json() as {items:{expiresAt:string;current:boolean; os:string; ip:string|null}[]};
  assert.deepEqual(page.items.map(row => [row.current, row.expiresAt,row.os,row.ip]),
    [[true,previousExpiry!.toISOString(),'other',null]]);
  const login = await fetch(base+'/auth/login',{method:'POST',
    headers:{origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'},
    body:JSON.stringify({email:identity,password:env.DEMO_USER_PASSWORD}),
  });
  assert.equal(login.status,200,await login.clone().text());
  assert.ok(login.headers.get('set-cookie'));
});
