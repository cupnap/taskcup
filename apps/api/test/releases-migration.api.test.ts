import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { migrate } from '../src/migrate';
import {legacyColumns} from './fixtures/legacy-columns';

const snapshot = (db: Pool, historyColumns: string) => db.query(`
  SELECT p.key,i.id,i.number,i.title,i.type_id,i.status_id,i.priority_id,i.author_id,i.assignee_id,i.updated_at,
    i.parent_id,i.resolution_id,
    (SELECT jsonb_agg(to_jsonb(h) ORDER BY h.id) FROM
      (SELECT ${historyColumns} FROM issue_history WHERE issue_id=i.id) h) AS history
  FROM issues i JOIN projects p ON p.id=i.project_id ORDER BY p.key,i.number`).then(result => result.rows);

test('release migrations preserve the demo seed, existing issues and notification targets', async () => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin = new Pool({connectionString: url.toString()});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  url.pathname = '/' + name;
  const db = new Pool({connectionString: url.toString()});
  try {
    await admin.query('CREATE DATABASE ' + name);
    await migrate(db, '1650');
    const seed = () => promisify(execFile)('pnpm', ['run', 'seed'], {
      cwd: join(__dirname, '..'), timeout: 15_000,
      env: {...process.env, DATABASE_URL: url.toString(), DEMO_ADMIN_PASSWORD: 'test-admin-password',
        DEMO_USER_PASSWORD: 'test-user-password'},
    });
    await seed();
    const {rows: [issue]} = await db.query<{id: string; project_id: string; author_id: string}>(`
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,description)
      SELECT p.id,1,t.id,s.id,r.id,'Перепроверить документ перед отправкой',p.lead_id,'Из сида предыдущего этапа'
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default CROSS JOIN issue_priorities r
      WHERE p.key='MOB' AND r.is_default RETURNING id,project_id,author_id`);
    assert.ok(issue);
    await db.query(
      `INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
      VALUES($1,$2,'title','"Согласовать документ"','"Перепроверить документ перед отправкой"')`,
      [issue.id, issue.author_id],
    );
    await db.query('INSERT INTO notification_state(user_id) VALUES($1)', [issue.author_id]);
    await db.query(
      `INSERT INTO notifications(user_id,actor_id,webhook_id,webhook_reason,first_event_at,last_event_at)
       VALUES($1,$1,gen_random_uuid(),'continuous_failures',now(),now())`, [issue.author_id],
    );
    const historyColumns = await legacyColumns(db, 'issue_history');
    const before = await snapshot(db, historyColumns);
    assert.equal(before.length, 1);
    const legacyNotice = (await db.query('SELECT id,webhook_id,webhook_reason FROM notifications')).rows;
    await migrate(db);
    await seed();
    assert.deepEqual(await snapshot(db, historyColumns), before);
    assert.deepEqual((await db.query('SELECT id,webhook_id,webhook_reason FROM notifications')).rows, legacyNotice);
    assert.equal((await db.query('SELECT 1 FROM release_versions')).rowCount, 0);
    assert.equal((await db.query('SELECT 1 FROM release_issue_versions')).rowCount, 0);
    const {rows: [version]} = await db.query<{id: string}>(
      "INSERT INTO release_versions(project_id,name,position) VALUES($1,'Сверка контрактов',1) RETURNING id", [issue.project_id],
    );
    await db.query(
      "INSERT INTO release_issue_versions(project_id,issue_id,field,version_id) VALUES($1,$2,'fixVersions',$3)",
      [issue.project_id, issue.id, version!.id],
    );
    assert.deepEqual(await snapshot(db, historyColumns), before);
    await assert.rejects(db.query(
      `INSERT INTO notifications(user_id,issue_id,release_version_id,actor_id,first_event_at,last_event_at)
       VALUES($1,$2,$3,$1,now(),now())`, [issue.author_id, issue.id, version!.id],
    ), {code: '23514'});
  } finally {
    try {
      await db.end();
      // Let PostgreSQL finish disconnecting the test sessions after the rejected insert.
      await admin.query('DROP DATABASE IF EXISTS ' + name);
    } finally {
      await admin.end();
    }
  }
});
