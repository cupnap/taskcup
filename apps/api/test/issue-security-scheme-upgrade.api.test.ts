import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {tokenHash} from '../src/core';
import {createTestServer} from './harness';

async function snapshot(pool: Pool) {
  const projects = await pool.query('SELECT id,key,name,lead_id FROM projects ORDER BY key');
  const levels = await pool.query('SELECT id,project_id,name,principals FROM permission_levels ORDER BY id');
  const issues = await pool.query('SELECT id,project_id,author_id,title,security_level_id FROM issues ORDER BY id');
  // Comment audience columns and the imported author are added by later migrations and stay empty for these rows.
  const histories = await pool.query(`SELECT to_jsonb(h)-ARRAY['visibility_kind','visibility_target','visibility_project_id',
    'next_visibility_kind','next_visibility_target','next_visibility_project_id','external_author'] AS row FROM issue_history h
    WHERE field='securityLevelId' ORDER BY id`);
  return {projects: projects.rows, levels: levels.rows, issues: issues.rows, histories: histories.rows.map(({row}) => row as unknown)};
}

test('security scheme migrations preserve existing issue references, history and access on the demo seed', async t => {
  let before: Awaited<ReturnType<typeof snapshot>>;
  const cookie = randomBytes(32).toString('hex');
  let route = '';
  const config = await readFile(join(__dirname, '../../../seed.env.example'), 'utf8');
  const demo = Object.fromEntries(config.trim().split('\n').map(row => row.split('=')));
  const {db, base, close} = await createTestServer(async () => {
    const legacy = new Pool({connectionString: process.env.DATABASE_URL});
    try {
      assert.equal((await legacy.query("SELECT to_regclass('shared_workflow_schemes') AS relation")).rows[0]?.relation, null);
      await promisify(execFile)(process.execPath, ['--import', 'tsx', join(__dirname, '../src/seed.ts')], {
        env: {...process.env, ...demo},
      });
      const {rows: [lead]} = await legacy.query<{id: string; lead_id: string}>("SELECT id,lead_id FROM projects WHERE key='MOB'");
      const {rows: [level]} = await legacy.query<{id: string}>(
        "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Закрытая проверка',ARRAY['role:admin']) RETURNING id",
        [lead!.id],
      );
      const {rows: [issue]} = await legacy.query<{id: string; number: number}>(
        `WITH issue_number AS (
            UPDATE issue_counters SET last_number=last_number+1 WHERE project_id=$1 RETURNING last_number
          )
          INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,security_level_id)
          SELECT $1,c.last_number,t.id,s.id,r.id,'Проверить старый счёт',$2,$3 FROM issue_number c
            JOIN issue_types t ON t.project_id=$1 AND t.is_default
            JOIN issue_statuses s ON s.project_id=$1 AND s.is_default
            JOIN project_issue_priorities r ON r.project_id=$1 AND r.is_default
          RETURNING id,number`,
        [lead!.id, lead!.lead_id, level!.id],
      );
      await legacy.query(
        `INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
         VALUES($1,$2,'securityLevelId','null'::jsonb,to_jsonb($3::uuid))`, [issue!.id, lead!.lead_id, level!.id]);
      await legacy.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",
        [lead!.lead_id, tokenHash(cookie)]);
      route = '/issues/MOB-' + issue!.number + '/security';
      before = await snapshot(legacy);
      assert.equal(before.projects.length, 2);
      assert.equal(before.levels.length, 1);
      assert.ok(before.issues.length >= 1);
    } finally {
      await legacy.end();
    }
    return createApp();
  }, undefined, '2150');
  t.after(close);
  assert.deepEqual(await snapshot(db.pool), before!);
  const response = await fetch(base + route, {headers: {cookie: 'taskcup_session=' + cookie}});
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json() as {level: {name: string}}).level.name, 'Закрытая проверка');
});
