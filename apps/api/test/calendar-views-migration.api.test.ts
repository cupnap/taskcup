import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {settleBackfills} from '../src/core/backfills';
import '../src/generated/features';
import {migrate} from '../src/migrate';

test('demo seed, existing issue activity and last-view records survive calendar migrations', async () => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const control = new Pool({connectionString: url.toString()});
  const database = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  url.pathname = '/' + database;
  const pool = new Pool({connectionString: url.toString()});

  try {
    await control.query('CREATE DATABASE ' + database);
    await migrate(pool, '2850');
    await promisify(execFile)('pnpm', ['run', 'seed'], {
      cwd: join(__dirname, '..'), timeout: 30_000,
      env: {...process.env, DATABASE_URL: url.toString(),
        DEMO_ADMIN_PASSWORD: 'Пароль для тестового администратора', DEMO_USER_PASSWORD: 'Пароль для тестового участника'},
    });
    const {rows: [issue]} = await pool.query<{id: string; author_id: string}>(`
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,due_date)
      SELECT p.id,1,t.id,s.id,c.default_id,'Проверить сроки оформления накладной',p.lead_id,'2025-02-14'
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN issue_config_projects v ON v.project_id=p.id
      JOIN issue_config_schemes c ON c.id=v.priority_scheme_id
      WHERE p.key='OPS' RETURNING id,author_id`);
    assert.ok(issue);
    await pool.query(`INSERT INTO issue_comments(issue_id,author_id,body) VALUES($1,$2,'Согласовано с перевозчиком')`,
      [issue.id, issue.author_id]);
    await pool.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
      VALUES($1,$2,'dueDate',to_jsonb('2025-02-12'::text),to_jsonb('2025-02-14'::text))`, [issue.id, issue.author_id]);
    await pool.query('INSERT INTO query_issue_views(user_id,issue_id,viewed_at) VALUES($1,$2,now())', [issue.author_id, issue.id]);
    async function snapshot() {
      const {rows: [record]} = await pool.query<{projects: unknown[]; issues: unknown[]}>(`SELECT
        (SELECT jsonb_agg(jsonb_build_array(id,key,name,lead_id) ORDER BY key) FROM projects) AS projects,
        (SELECT jsonb_agg(jsonb_build_array(i.id,i.project_id,i.number,i.title,i.due_date,i.author_id)
          ORDER BY i.project_id,i.number) FROM issues i) AS issues,
        (SELECT jsonb_agg(jsonb_build_array(id,issue_id,author_id,body,created_at) ORDER BY id) FROM issue_comments) AS comments,
        (SELECT jsonb_agg(jsonb_build_array(id,issue_id,actor_id,field,old_value,new_value,created_at) ORDER BY id) FROM issue_history) AS history,
        (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.user_id,v.issue_id) FROM query_issue_views v) AS views`);
      return record!;
    }
    const before = await snapshot();
    assert.equal(before.projects.length, 2);
    assert.equal(before.issues.length, 1);
    await migrate(pool,'2867');
    await pool.query(`INSERT INTO views_navigation(user_id,kind,target_id,starred)
      SELECT $1,'project',project_id,true FROM issues WHERE id=$2`,[issue.author_id,issue.id]);
    await migrate(pool);
    const navigationCheck = () => pool.query(`SELECT convalidated FROM pg_constraint
      WHERE conrelid='views_navigation'::regclass AND conname='views_navigation_kind_check'`);
    assert.deepEqual((await navigationCheck()).rows,[{convalidated:false}]);
    await pool.query("INSERT INTO views_navigation(user_id,kind,target_id) VALUES($1,'plan',$2)",[issue.author_id,issue.id]);
    await assert.rejects(
      pool.query("INSERT INTO views_navigation(user_id,kind,target_id) VALUES($1,'other',$2)",[issue.author_id,issue.id]),
      {code:'23514'},
    );
    await settleBackfills(pool);
    assert.deepEqual((await navigationCheck()).rows,[{convalidated:true}]);
    assert.deepEqual(await snapshot(), before);
    const {rows: [upgrade]} = await pool.query(`SELECT
      (SELECT count(*)::int FROM views_navigation) AS entries,
      (SELECT count(*)::int FROM views_sidebar) AS preferences,
      (SELECT count(*)::int FROM views_list_grouping) AS grouping,
      to_regclass('views_comments_by_author')::text AS author_index`);
    assert.deepEqual(upgrade, {entries: 2, preferences: 0, grouping: 0, author_index: 'views_comments_by_author'});
  } finally {
    await pool.end();
    try {
      // The migration runner can still be closing an already-released client.
      // A normal drop lets PostgreSQL drain it without terminating that socket.
      await control.query('DROP DATABASE IF EXISTS ' + database);
    } finally {
      await control.end();
    }
  }
});
