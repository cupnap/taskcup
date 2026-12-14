import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';

test('upgrades a demo seed with existing issues, parent links, and soft deletions', async () => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const control = new Pool({connectionString:url.toString()});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-','');
  url.pathname = '/' + name;
  const db = new Pool({connectionString:url.toString()});
  const snapshot = async () => (await db.query(
    `SELECT id,project_id,number,title,description,type_id,status_id,parent_id,security_level_id,deleted_at
     FROM issues ORDER BY project_id,number`,
  )).rows;
  try {
    await control.query('CREATE DATABASE ' + name);
    await migrate(db,'2000');
    await promisify(execFile)('pnpm',['run','seed'],{
      cwd:join(__dirname,'..'),timeout:20_000,
      env:{...process.env,DATABASE_URL:url.toString(),DEMO_ADMIN_PASSWORD:'test-admin-password',DEMO_USER_PASSWORD:'test-user-password'},
    });
    const {rows:[seed]} = await db.query<{id:string;project_id:string}>(
      `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,description,author_id)
       SELECT p.id,c.last_number+1,t.id,s.id,r.id,'Сверить предрейсовый контроль','## Регламент',p.lead_id
       FROM projects p JOIN issue_counters c ON c.project_id=p.id
       JOIN issue_types t ON t.project_id=p.id AND t.is_default
       JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
       JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default
       WHERE p.key='MOB' RETURNING id,project_id`,
    );
    assert.ok(seed);
    await db.query(
      `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,parent_id,deleted_at)
       SELECT p.project_id,p.number+1,t.id,p.status_id,p.priority_id,'Старая отменённая проверка',p.author_id,p.id,statement_timestamp()
       FROM issues p JOIN issue_types t ON t.project_id=p.project_id AND t.subtask WHERE p.id=$1`, [seed.id],
    );
    const before = await snapshot();
    await migrate(db);
    assert.deepEqual(await snapshot(),before);
    assert.equal((await db.query('SELECT id FROM issues WHERE archived_at IS NOT NULL OR trash_root IS NOT NULL')).rowCount,0);
  } finally {
    await db.end();
    await control.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await control.end();
  }
});
