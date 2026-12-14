import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {createTestServer} from './harness';

async function snapshot(db: Pool) {
  const snapshotTables = ['projects','issues','issue_history','notification_schemes','notification_state','notifications',
    'notification_changes','mail_preferences','mail_delivery'];
  const rows = await Promise.all(snapshotTables.map(table => db.query(
    `SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)) AS snapshot FROM ${table} t`,
  )));
  return rows.map(result => result.rows[0]?.snapshot);
}

test('migration keeps an existing demo issue, scheme, unread history and queued mail', async t => {
  let before: Awaited<ReturnType<typeof snapshot>>;
  const server = await createTestServer(async () => {
    const legacy = new Pool({connectionString:process.env.DATABASE_URL});
    try {
      await legacy.query('DROP TABLE notification_custom_events,mail_notification_templates');
      await legacy.query("DELETE FROM taskcup_migrations WHERE name IN ('3450_notifications_custom_events.sql','3460_mail_notification_templates.sql')");
      await promisify(execFile)(process.execPath, ['--import','tsx',join(__dirname,'../src/seed.ts')], {
        env:{...process.env, DEMO_ADMIN_PASSWORD:'test-admin-password', DEMO_USER_PASSWORD:'test-user-password'},
      });
      const {rows:[issue]} = await legacy.query<{id:string; author_id:string}>(`
        INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
        SELECT p.id,1,t.id,s.id,r.id,'Сверить итоги вечерней смены',p.lead_id
        FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
        JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
        JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.key='MOB'
        RETURNING id,author_id`);
      assert.ok(issue);
      await legacy.query(`UPDATE projects SET notification_rules='{"commented":["assignee"]}' WHERE key='MOB'`);
      await legacy.query(`INSERT INTO notification_state(user_id,unread_count,preferences)
        VALUES($1,1,'{"events":{"commented":false}}')`, [issue.author_id]);
      await legacy.query(`WITH groups AS (
          INSERT INTO notifications(user_id,issue_id,actor_id,first_event_at,last_event_at)
          VALUES($1,$2,$1,now(),now()) RETURNING id
        ), events AS (INSERT INTO notification_events(id) VALUES(gen_random_uuid()) RETURNING id)
        INSERT INTO notification_changes(event_id,user_id,notification_id,event_at,event_position,changes)
        SELECT e.id,$1,g.id,now(),1,'[{"kind":"created"}]' FROM groups g CROSS JOIN events e`, [issue.author_id,issue.id]);
      await legacy.query("INSERT INTO mail_preferences(user_id,enabled,digest,events) VALUES($1,true,'instant','{}')", [issue.author_id]);
      await legacy.query(`INSERT INTO mail_delivery(user_id,issue_id,available_at,items)
        VALUES($1,$2,'infinity','[{"kind":"created"}]')`, [issue.author_id,issue.id]);
      before = await snapshot(legacy);
    } finally {
      await legacy.end();
    }
    return createApp();
  });
  t.after(server.close);
  assert.deepEqual(await snapshot(server.db.pool), before!);
  assert.equal((await server.db.pool.query('SELECT FROM notification_custom_events')).rowCount, 0);
  assert.equal((await server.db.pool.query('SELECT FROM mail_notification_templates WHERE version=1 AND template IS NULL')).rowCount, 4);
});
