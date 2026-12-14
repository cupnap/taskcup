import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';
import {seed} from '../src/seed';
import {completeMigrationBackfills} from './backfill-fixture';

test('query migration preserves a seeded workspace, saved filter and previous sessions', async t => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin = new Pool({connectionString: url.toString()});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  url.pathname = '/' + name;
  const pool = new Pool({connectionString: url.toString()});
  t.after(async () => {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  });
  for (const key of ['DEMO_ADMIN_PASSWORD', 'DEMO_USER_PASSWORD']) {
    const previous = process.env[key];
    process.env[key] = randomUUID();
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  await admin.query('CREATE DATABASE ' + name);
  await migrate(pool, '2450');
  await seed(pool);
  const {rows: [project]} = await pool.query<{id: string; lead_id: string}>("SELECT id,lead_id FROM projects WHERE key='MOB'");
  const {rows: [issue]} = await pool.query<{id: string; status_id: string}>(`
    INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,created_at)
    SELECT $1,1,t.id,d.id,r.id,'Проверить вход в мобильный кабинет',$2,'2025-10-05 12:00Z'
    FROM issue_types t,issue_statuses d,issue_priorities r WHERE t.project_id=$1 AND t.is_default
      AND d.project_id=$1 AND d.category='done' AND r.is_default RETURNING id,status_id`, [project!.id, project!.lead_id]);
  await pool.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
    SELECT $1,$2,'statusId',to_jsonb(s.id::text),to_jsonb($3::text),'2025-10-08 15:20Z'
    FROM issue_statuses s WHERE s.project_id=$4 AND s.is_default`, [issue!.id, project!.lead_id, issue!.status_id, project!.id]);
  const {rows: [filter]} = await pool.query<{id: string}>(`
    INSERT INTO query_saved_filters(owner_id,name,q,share_kind,project_id)
    VALUES($1,'Мобильный кабинет · закрытые задачи','project = MOB AND statusCategory = done','project',$2)
    RETURNING id`, [project!.lead_id, project!.id]);
  await pool.query('INSERT INTO query_filter_preferences(filter_id,user_id,favorite) VALUES ($1,$2,true)',
    [filter!.id, project!.lead_id]);
  const {rows: [session]} = await pool.query<{id: string}>(`
    INSERT INTO sessions(user_id,token_hash,created_at,expires_at)
    VALUES($1,$2,'2025-10-01 06:00Z','2025-11-01 00:00Z'),
          ($1,$3,'2025-10-09 06:00Z','2025-11-01 00:00Z') RETURNING id`, [project!.lead_id, randomUUID(), randomUUID()]);

  const snapshot = async () => {
    const projects = await pool.query('SELECT id,key,name,lead_id FROM projects ORDER BY key');
    const issues = await pool.query('SELECT id,title,project_id,number,status_id,author_id,created_at FROM issues ORDER BY id');
    const filters = await pool.query(`SELECT f.id,f.name,f.q,f.share_kind,f.project_id,f.owner_id,p.favorite
      FROM query_saved_filters f JOIN query_filter_preferences p ON p.filter_id=f.id ORDER BY f.id`);
    return {projects: projects.rows, issues: issues.rows, filters: filters.rows};
  };
  const before = await snapshot();
  assert.deepEqual(before.projects.map(row => row.key), ['MOB', 'OPS']);
  await migrate(pool);
  assert.deepEqual(await snapshot(), before);
  assert.equal((await pool.query('SELECT FROM issues WHERE id=$1 AND query_status_entered_at IS NOT NULL', [issue!.id])).rowCount, 0);
  assert.equal((await pool.query('SELECT FROM sessions WHERE user_id=$1 AND previous_login_at IS NOT NULL', [project!.lead_id])).rowCount, 0);
  await completeMigrationBackfills(url);
  const {rows: [status]} = await pool.query<{changed: Date}>(`SELECT query_effective_category_date(
      i.created_at,i.query_status_entered_at,i.status_category_changed_at,s.query_category_changed_at
    ) AS changed FROM issues i JOIN issue_statuses s ON s.id=i.status_id WHERE i.id=$1`, [issue!.id]);
  assert.equal(status!.changed.toISOString(), '2025-10-08T15:20:00.000Z');
  const {rows: logins} = await pool.query<{id: string; previous_login_at: Date | null}>(`SELECT id,previous_login_at
    FROM sessions WHERE user_id=$1 ORDER BY created_at,id`, [project!.lead_id]);
  assert.equal(logins[0]!.id, session!.id);
  assert.equal(logins[0]!.previous_login_at, null);
  assert.equal(logins[1]!.previous_login_at?.toISOString(), '2025-10-01T06:00:00.000Z');
  assert.equal((await pool.query('SELECT FROM query_filter_grants WHERE filter_id=$1', [filter!.id])).rowCount, 0);
});
