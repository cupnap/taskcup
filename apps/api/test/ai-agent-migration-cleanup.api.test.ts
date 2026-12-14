import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';
import {SecretKeys, SecretStore} from '../src/modules/secrets';
import {backfillFixture} from './backfill-fixture';

test('upgrade removes the unused issue-number projection and both hot-write triggers', async () => {
  const target = new URL(process.env.DATABASE_URL!);
  assert.ok(target.pathname.endsWith('_test'));
  const admin = new Pool({connectionString: target.href});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  target.pathname = '/' + name;
  const pool = new Pool({connectionString: target.href});
  const objects = async () => (await pool.query<{
    projection: string | null; routine: string | null; triggers: string[];
  }>(`SELECT to_regclass('query_issue_numbers')::text AS projection,
      to_regprocedure('query_sync_issue_number()')::text AS routine,
      ARRAY(SELECT tgname::text FROM pg_trigger WHERE tgrelid='issues'::regclass
        AND tgname IN ('query_sync_issue_number','query_truncate_issue_number') ORDER BY tgname) AS triggers`)).rows[0];
  try {
    await admin.query('CREATE DATABASE ' + name);
    await migrate(pool, '2326');
    assert.deepEqual(await objects(), {
      projection: 'query_issue_numbers', routine: 'query_sync_issue_number()',
      triggers: ['query_sync_issue_number', 'query_truncate_issue_number'],
    });
    await migrate(pool);
    await migrate(pool);
    assert.deepEqual(await objects(), {projection: null, routine: null, triggers: []});
  } finally {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  }
});

test('upgrade erases old sessions and sealed texts in resumable portions only for erased owners', async t => {
  const name = 'ai-agents.erased-owner-sessions';
  const owner = '7230af12-396e-4cf3-9eb3-72f072f4255e';
  const agent = '691239d4-f2f6-4115-8a70-b2613510a72d';
  const project = 'c10d1c1c-2660-4b13-bb55-5d81ce60bac2';
  const issue = '23679378-6942-449e-991b-a6f45db86c6d';
  const erased = 'dc5f79ad-e1ab-40a4-bd63-d4de338df5c7';
  const deactivated = 'ea16efff-f24c-45cb-aeba-faed3ae7ca62';
  const pending = '1c1bde27-eaa6-4bcb-a426-311e74743b71';
  const run = '3fbce36c-ab9c-4776-b4ab-4b98e678b712';
  const sessionId = (n: number) => '7d504df0-7da1-4b56-9925-' + String(n).padStart(12, '0');
  const erasedCount = 251;
  const kept = [sessionId(erasedCount + 1), sessionId(erasedCount + 2), sessionId(erasedCount + 3)];
  const vault = new SecretStore(new SecretKeys());
  const ref = (id: string) => ({namespace: 'ai-agents.session', reference: id});
  const content = 'Уточни состав поставки и адрес разгрузки.';
  const f = await backfillFixture(t, '3414', async pool => {
    await pool.query(`INSERT INTO users(id,email,name,active,service_account,deleted_at,deletion_at,deletion_restore_active)
      VALUES ($1,'lead@example.test','Руководитель проекта',true,false,NULL,NULL,NULL),
        ($2,'shipping@service.invalid','Агент склада',true,true,NULL,NULL,NULL),
        ($3,'deleted:'||$3::uuid::text||'@deleted.invalid','Former user',false,false,now()-interval '2 days',NULL,NULL),
        ($4,'inactive@example.test','Оператор склада',false,false,NULL,NULL,NULL),
        ($5,'pending@example.test','Оператор приёмки',false,false,NULL,now()+interval '7 days',true)`,
    [owner, agent, erased, deactivated, pending]);
    await pool.query("INSERT INTO projects(id,key,name,lead_id) VALUES($1,'RAMP','Работа склада',$2)", [project, owner]);
    await pool.query(`INSERT INTO issues(id,project_id,number,title,type_id,status_id,priority_id,author_id)
      SELECT $1,$2,1,'Сверить накладные',t.id,s.id,p.id,$3
      FROM issue_types t,issue_statuses s,project_issue_priorities p
      WHERE t.project_id=$2 AND t.is_default AND s.project_id=$2 AND s.is_default AND p.project_id=$2 AND p.is_default`, [issue, project, owner]);
    await pool.query(`INSERT INTO ai_agent_profiles(id,project_id,account_id,name,description,enabled)
      VALUES($1,$2,$1,'Агент склада','',true)`, [agent, project]);
    await pool.query(`INSERT INTO ai_agent_sessions(id,agent_id,issue_id,owner_id,owner_credential,agent_version,state)
      SELECT id,$1::uuid,$2::uuid,$3::uuid,'{}'::jsonb,1,'succeeded' FROM unnest($4::uuid[]) id
      UNION ALL SELECT id,$1,$2,owner,'{}'::jsonb,1,'waiting' FROM unnest($5::uuid[],$6::uuid[]) AS other(id,owner)`,
    [agent, issue, erased, Array.from({length: erasedCount}, (_, index) => sessionId(index + 1)), kept, [owner, deactivated, pending]]);
    for (let n = 1; n <= erasedCount + kept.length; n++) await vault.put(pool, ref(sessionId(n)), content);
    await pool.query(`WITH rule AS (
      INSERT INTO automation_rules(name,enabled,actor_id,owner_id,notify_on_error,trigger,steps)
      VALUES('Сверка накладных',false,$1,$1,false,'{"kind":"manual"}','[]') RETURNING id
    )
    INSERT INTO automation_runs(id,rule_id,rule_version,source,project_id,issue_id,context,ready_at)
    SELECT $2,rule.id,1,'legacy run',$3,$4,jsonb_build_object('agentContinuation',jsonb_build_object('sessionId',$5::text)),'infinity'
    FROM rule`, [owner, run, project, issue, sessionId(erasedCount)]);
    await pool.query('UPDATE ai_agent_sessions SET automation_run_id=$2 WHERE id=$1', [sessionId(erasedCount), run]);
  });
  const pool = f.db.pool;
  const remaining = async () => (await pool.query<{id: string}>('SELECT id FROM ai_agent_sessions ORDER BY id')).rows.map(row => row.id);
  assert.equal((await remaining()).length, erasedCount + kept.length);
  const first = f.worker();
  for (let i = 0; i < 100 && !(await f.progress(name))?.last_id; i++) {
    if (!await first.step()) break;
  }
  const checkpoint = await f.progress(name);
  assert.ok(checkpoint?.last_id && !checkpoint.completed, 'the first portion must persist a cursor');
  const afterFirst = await remaining();
  assert.ok(afterFirst.length < erasedCount + kept.length && afterFirst.length > kept.length);
  assert.equal(await vault.read(pool, ref(sessionId(1))), null);
  assert.equal(await vault.read(pool, ref(sessionId(erasedCount))), content);
  await first.onModuleDestroy();

  const resumed = f.worker();
  const locked = await pool.connect();
  try {
    await locked.query('BEGIN');
    await locked.query('SELECT id FROM ai_agent_sessions WHERE id=$1 FOR UPDATE', [afterFirst[0]]);
    assert.equal(await resumed.step(), true);
    assert.deepEqual(await f.progress(name), checkpoint);
    assert.deepEqual(await remaining(), afterFirst);
  } finally {
    await locked.query('ROLLBACK');
    locked.release();
  }
  assert.equal(await resumed.step(), true);
  assert.deepEqual(await remaining(), afterFirst.slice(50), 'a locked portion is retried at half size');
  await f.fill(name, resumed);
  assert.deepEqual(await remaining(), kept);
  assert.equal((await pool.query("SELECT ready_at<'infinity' AS resumed FROM automation_runs WHERE id=$1", [run])).rows[0]?.resumed, true);
  assert.deepEqual((await pool.query<{reference: string}>(
    "SELECT reference FROM integration_secrets WHERE namespace='ai-agents.session' ORDER BY reference",
  )).rows.map(row => row.reference), kept);
  for (const id of kept) assert.equal(await vault.read(pool, ref(id)), content);
  await resumed.onModuleDestroy();
});
