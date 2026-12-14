import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';
import {seed} from '../src/seed';

test('notification lifecycle migration backfills the seeded scheme and preserves explicit preferences', async t => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin = new Pool({connectionString:url.toString()});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-','');
  url.pathname = '/' + name;
  const pool = new Pool({connectionString:url.toString()});
  t.after(async () => {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  });
  for (const key of ['DEMO_ADMIN_PASSWORD','DEMO_USER_PASSWORD']) {
    const previous = process.env[key];
    process.env[key] = randomUUID();
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  await admin.query('CREATE DATABASE ' + name);
  await migrate(pool,'3451');
  await seed(pool);
  const id = '00000000-0000-4000-8000-000000000007';
  await pool.query(`UPDATE notification_schemes SET rules=rules || '{"commentDeleted":[]}',version=7 WHERE id=$1`,[id]);
  await pool.query(`UPDATE projects SET notification_rules='{"deleted":[]}',notification_scheme_version=3 WHERE key='OPS'`);
  const snapshot = async () => (await pool.query(`SELECT
    (SELECT jsonb_agg(jsonb_build_array(id,key,lead_id,notification_scheme_id,notification_rules,notification_scheme_version) ORDER BY id)
      FROM projects) AS projects,
    (SELECT jsonb_agg(jsonb_build_array(id,email,name,active) ORDER BY id) FROM users) AS users,
    (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM issues i) AS issues`)).rows;

  const before = await snapshot();
  const scheme = async () => (await pool.query<{rules:Record<string,string[]>;version:number}>(
    'SELECT rules,version FROM notification_schemes WHERE id=$1',[id],
  )).rows[0]!;
  const legacy = await scheme();
  assert.ok(legacy.rules.deleted === undefined);
  await migrate(pool,'3452');
  assert.deepEqual(await snapshot(),before);
  const stakeholders = ['watchers','assignee','author'];
  assert.deepEqual(await scheme(),{version:8,rules:{...legacy.rules,deleted:stakeholders,commentEdited:stakeholders}});
});
