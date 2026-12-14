import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import type {WorkflowState} from '@taskcup/shared';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {response} from './issues-fixture';
import {assertSeededWorkflowLabels, legacyWorkflowRows} from './workflow-upgrade-snapshot';

async function snapshot(pool: Pool) {
  const workflows = await legacyWorkflowRows(pool);
  const statuses = await pool.query('SELECT id,project_id,name,category,position,is_default,color FROM issue_statuses ORDER BY id');
  const issues = await pool.query('SELECT id,project_id,title,status_id,type_id FROM issues ORDER BY id');
  return {workflows, statuses: statuses.rows, issues: issues.rows};
}

test('shared workflow configuration preserves both seeded projects, local drafts and assigned issue statuses on upgrade', async t => {
  const env = Object.fromEntries(
    (await readFile(join(__dirname, '../../../seed.env.example'), 'utf8')).trim().split('\n').map(row => row.split('=')),
  );
  const token = randomBytes(32).toString('hex');
  const headers = {cookie: 'taskcup_session=' + token};
  let before: Awaited<ReturnType<typeof snapshot>>;
  let projectId: string;
  const {db, base, close} = await createTestServer(async () => {
    const legacy = new Pool({connectionString: process.env.DATABASE_URL});
    try {
      assert.equal((await legacy.query("SELECT to_regclass('shared_workflow_schemes') AS relation")).rows[0]?.relation, null);
      await promisify(execFile)(process.execPath, ['--import', 'tsx', join(__dirname, '../src/seed.ts')], {
        env: {...process.env, ...env},
      });
      const {rows: [owner]} = await legacy.query<{id: string}>("SELECT id FROM users WHERE email='maria@taskcup.test'");
      const {rows: [project]} = await legacy.query<{id: string}>("SELECT id FROM projects WHERE key='MOB'");
      projectId = project!.id;
      await legacy.query(
        `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
         SELECT $1,1,t.id,s.id,r.id,'Проверить готовность мобильного кабинета',$2
         FROM issue_types t JOIN issue_statuses s ON s.project_id=t.project_id AND s.category='in_progress'
         JOIN project_issue_priorities r ON r.project_id=t.project_id AND r.is_default
         WHERE t.project_id=$1 AND t.is_default`, [projectId, owner!.id],
      );
      await legacy.query(
        `UPDATE workflow_schemes SET version=3,draft=jsonb_set(live,'{workflows,0,name}','"Сборка кабинета"') WHERE project_id=$1`,
        [projectId],
      );
      await legacy.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",
        [owner!.id, tokenHash(token)]);
      before = await snapshot(legacy);
      assert.equal(before.workflows.length, 2);
      assert.equal(before.issues.length, 1);
    } finally {
      await legacy.end();
    }
    return createApp();
  }, undefined, '2150');
  t.after(close);
  assert.deepEqual(await snapshot(db.pool), before!);
  await assertSeededWorkflowLabels(db.pool);
  const route = base + '/projects/' + projectId! + '/workflow';
  assert.deepEqual(await response(await fetch(route + '/scheme', {headers}), 200), {
    mode: 'company-managed', schemeId: null, name: null, migrationId: null,
  });
  const state = await response<WorkflowState>(await fetch(route, {headers}), 200);
  assert.equal(state.version, 3);
  assert.equal(state.draft?.workflows[0]!.name, 'Сборка кабинета');
  assert.equal((await response<{statusId: string}>(await fetch(base + '/issues/MOB-1', {headers}), 200)).statusId,
    before!.issues[0]!.status_id);
});
