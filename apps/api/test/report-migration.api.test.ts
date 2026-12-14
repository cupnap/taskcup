import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { migrate } from '../src/migrate';
import { seed } from '../src/seed';

async function snapshot(db: Pool) {
  const {rows} = await db.query(`
    SELECT p.id,p.key,p.name,p.lead_id,
      (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.number) FROM issues i WHERE i.project_id=p.id) AS issues,
      (SELECT jsonb_agg(to_jsonb(b) ORDER BY b.id) FROM boards b WHERE b.project_id=p.id) AS boards,
      (SELECT jsonb_agg(to_jsonb(h) ORDER BY h.id) FROM issue_history h
        JOIN issues i ON i.id=h.issue_id WHERE i.project_id=p.id) AS history
    FROM projects p ORDER BY p.key`);
  return rows;
}

test('report migrations preserve the real demo seed, legacy issues and history', async () => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin = new Pool({connectionString:url.toString()});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-','');
  url.pathname = '/' + name;
  const db = new Pool({connectionString:url.toString()});
  const passwordKeys = ['DEMO_ADMIN_PASSWORD','DEMO_USER_PASSWORD'] as const;
  const previous = passwordKeys.map(key => process.env[key]);
  try {
    await admin.query('CREATE DATABASE ' + name);
    await migrate(db,'2900');
    for (const key of passwordKeys) process.env[key] = 'test-' + randomUUID();
    await seed(db);
    const {rows: [item]} = await db.query<{id: string; actor: string}>(`
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,story_points)
      SELECT p.id,1,t.id,s.id,r.id,'Согласовать даты отгрузки',p.lead_id,8
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default CROSS JOIN issue_priorities r
      WHERE p.key='OPS' AND r.is_default
      RETURNING id,author_id AS actor`);
    await db.query(`
      INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
      VALUES($1,$2,'storyPoints','3','8')`, [item!.id,item!.actor]);
    const before = await snapshot(db);
    assert.equal(before.length,2);
    assert.equal((await db.query("SELECT to_regclass('report_saved') AS relation")).rows[0]?.relation,null);
    await migrate(db,'2950');
    assert.deepEqual(await snapshot(db),before);
    assert.equal((await db.query('SELECT id FROM report_saved')).rowCount,0);
  } finally {
    for (const [index,key] of passwordKeys.entries()) {
      const old = previous[index];
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
    await db.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  }
});
