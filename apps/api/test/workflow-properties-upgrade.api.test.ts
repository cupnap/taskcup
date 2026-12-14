import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import type {Issue, WorkflowState} from '@taskcup/shared';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {response} from './issues-fixture';
import {assertSeededWorkflowLabels, legacyWorkflowRows} from './workflow-upgrade-snapshot';

async function snapshot(pool: Pool) {
  const workflows = await legacyWorkflowRows(pool);
  const issues = await pool.query('SELECT id,title,project_id,status_id,type_id FROM issues ORDER BY id');
  return {workflows, issues: issues.rows};
}

test('the workflow property upgrade preserves seeded local workflow drafts and existing issue permissions', async t => {
  const env = Object.fromEntries(
    (await readFile(join(__dirname, '../../../seed.env.example'), 'utf8')).trim().split('\n').map(row => row.split('=')),
  );
  const session = randomBytes(32).toString('hex');
  const headers = {
    cookie: 'taskcup_session=' + session, origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json',
  };
  let before: Awaited<ReturnType<typeof snapshot>>;
  let projectId: string;
  const server = await createTestServer(async () => {
    const legacy = new Pool({connectionString: process.env.DATABASE_URL});
    try {
      await promisify(execFile)(process.execPath, ['--import', 'tsx', join(__dirname, '../src/seed.ts')], {
        env: {...process.env, ...env},
      });
      const {rows: [owner]} = await legacy.query<{id: string}>("SELECT id FROM users WHERE email='maria@taskcup.test'");
      const {rows: [project]} = await legacy.query<{id: string}>("SELECT id FROM projects WHERE key='MOB'");
      projectId = project!.id;
      await legacy.query(
        `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
         SELECT $1,1,t.id,s.id,r.id,'Проверить мобильный кабинет',$2
         FROM issue_types t JOIN issue_statuses s ON s.project_id=t.project_id AND s.category='in_progress'
         JOIN project_issue_priorities r ON r.project_id=t.project_id AND r.is_default
         WHERE t.project_id=$1 AND t.is_default`, [projectId, owner!.id],
      );
      await legacy.query(
        `UPDATE workflow_schemes SET version=3,draft=jsonb_set(live,'{workflows,0,name}','"Приёмка кабинета"') WHERE project_id=$1`,
        [projectId],
      );
      await legacy.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",
        [owner!.id, tokenHash(session)]);
      before = await snapshot(legacy);
      assert.equal(before.workflows.length, 2);
      assert.equal(before.issues.length, 1);
    } finally {
      await legacy.end();
    }
    return createApp();
  }, undefined, '2250');
  t.after(server.close);
  assert.deepEqual(await snapshot(server.db.pool), before!);
  await assertSeededWorkflowLabels(server.db.pool);
  assert.equal((await server.db.pool.query("SELECT 1 FROM workflow_schemes WHERE status_properties<>'{}'::jsonb")).rowCount, 0);
  const state = await response<WorkflowState>(await fetch(server.base + '/projects/' + projectId! + '/workflow', {headers}), 200);
  assert.equal(state.draft?.workflows[0]?.name, 'Приёмка кабинета');
  const read = await response<Issue>(await fetch(server.base + '/issues/MOB-1', {headers}), 200);
  assert.equal(read.statusId, before!.issues[0]?.status_id);
  assert.ok(read.actions.includes('issue.edit'));
  const edited = await response<Issue>(await fetch(server.base + '/issues/MOB-1', {
    method: 'PATCH', headers, body: JSON.stringify({title: 'Сверить действующий кабинет'}),
  }), 200);
  assert.equal(edited.title, 'Сверить действующий кабинет');
});
