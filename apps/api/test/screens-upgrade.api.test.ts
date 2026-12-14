import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes, randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import type {Issue, IssueScreens} from '@taskcup/shared';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {response} from './issues-fixture';

async function snapshot(pool: Pool) {
  const projects = await pool.query('SELECT id,key,name FROM projects ORDER BY key');
  const issues = await pool.query(
    'SELECT id,project_id,number,type_id,status_id,title,description,labels,due_date FROM issues ORDER BY id',
  );
  return {projects: projects.rows, issues: issues.rows};
}

test('screen migration on the demo seed preserves existing card fields, issue type and default screen behavior', async t => {
  const env = Object.fromEntries(
    (await readFile(join(__dirname, '../../../seed.env.example'), 'utf8')).trim().split('\n').map(row => row.split('=')),
  );
  const token = randomBytes(32).toString('hex');
  const headers = {cookie: 'taskcup_session=' + token, origin: 'http://taskcup.test',
    'x-taskcup-request': '1', 'content-type': 'application/json'};
  let before: Awaited<ReturnType<typeof snapshot>>;
  const server = await createTestServer(async () => {
    const legacy = new Pool({connectionString: process.env.DATABASE_URL});
    try {
      assert.equal((await legacy.query("SELECT to_regclass('issue_screens') AS relation")).rows[0]?.relation, null);
      await promisify(execFile)(process.execPath, ['--import', 'tsx', join(__dirname, '../src/seed.ts')], {
        env: {...process.env, ...env},
      });
      await legacy.query(
        `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,description,labels,due_date,author_id)
         SELECT p.id,1,t.id,s.id,r.id,'Сверить макеты личного кабинета','Включить договоры за март',ARRAY['договоры'],'2027-03-15',p.lead_id
         FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
         JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
         JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.key='MOB'`,
      );
      await legacy.query(
        `INSERT INTO sessions(user_id,token_hash,expires_at) SELECT lead_id,$1,now()+interval '1 day' FROM projects WHERE key='MOB'`,
        [tokenHash(token)],
      );
      before = await snapshot(legacy);
      assert.equal(before.projects.length, 2);
      assert.equal(before.issues.length, 1);
    } finally {
      await legacy.end();
    }
    return createApp();
  }, undefined, '1955');
  t.after(server.close);
  assert.deepEqual(await snapshot(server.db.pool), before!);
  const path = server.base + '/issues/MOB-1';
  const issue = await response<Issue>(await fetch(path, {headers}), 200);
  assert.equal(issue.description, 'Включить договоры за март');
  assert.deepEqual(issue.labels, ['договоры']);
  const presentation = await response<IssueScreens>(await fetch(path + '/screens', {headers}), 200);
  assert.deepEqual([presentation.view, presentation.edit, presentation.layout, presentation.pins], [null, null, [], []]);
  const edited = await response<Issue>(await fetch(path, {method: 'PATCH', headers, body: JSON.stringify({dueDate: '2027-03-31'})}), 200);
  assert.equal(edited.dueDate, '2027-03-31');
});


test('the screen upgrade prunes references left behind by historical field deletions', async t => {
  const screenId = randomUUID();
  const tabId = randomUUID();
  const missing = randomUUID();
  const server = await createTestServer(async () => {
    const legacy = new Pool({connectionString: process.env.DATABASE_URL});
    try {
      await legacy.query(
        'INSERT INTO issue_screens(id,name,tabs,required) VALUES($1,$2,$3,$4)',
        [screenId, 'Складские данные', JSON.stringify([{id: tabId, name: 'Планирование', fields: ['dueDate', missing, 'title']}]),
          [missing, 'dueDate']],
      );
    } finally {
      await legacy.end();
    }
    return createApp();
  }, undefined, '1956');
  t.after(server.close);
  const {rows} = await server.db.pool.query('SELECT version,tabs,required FROM issue_screens WHERE id=$1', [screenId]);
  assert.deepEqual(rows, [{
    version: 1, tabs: [{id: tabId, name: 'Планирование', fields: ['dueDate', 'title']}], required: ['dueDate'],
  }]);
});
