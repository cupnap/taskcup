import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';
import {seed} from '../src/seed';
import {configureSeedPasswords} from './harness';

async function snapshot(pool:Pool) {
  const {rows}=await pool.query(`SELECT p.id AS project_id,p.key,p.name,p.lead_id,i.id AS issue_id,
    i.number,i.title,i.description,i.type_id,i.status_id,i.assignee_id,i.updated_at
    FROM projects p LEFT JOIN issues i ON i.project_id=p.id ORDER BY p.key,i.number`);
  return rows as {key:string;issue_id:string|null}[];
}

test('3100–3103 preserve the real demo seed with existing issues, workflow states and assignees',async t=>{
  configureSeedPasswords(t);
  const url=new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin=new Pool({connectionString:url.toString()});
  const name='taskcup_case_'+randomUUID().replaceAll('-','');
  url.pathname='/'+name;
  const pool=new Pool({connectionString:url.toString()});
  try {
    await admin.query('CREATE DATABASE '+name);
    await migrate(pool,'3100');
    await seed(pool);
    await pool.query(`
      INSERT INTO issues(project_id,number,title,description,type_id,status_id,priority_id,author_id,assignee_id)
      SELECT p.id,n,'Поставка в регион '||n,CASE n WHEN 1 THEN '' ELSE repeat('Сверить возвраты. ',700) END,
        t.id,s.id,r.id,p.lead_id,CASE WHEN n=1 THEN p.lead_id END
      FROM projects p CROSS JOIN generate_series(1,2) n
      JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default`);
    const before=await snapshot(pool);
    assert.deepEqual(before.map(row=>row.key),['MOB','MOB','OPS','OPS']);
    assert.ok(before.every(row=>row.issue_id));
    assert.deepEqual((await pool.query("SELECT to_regclass('chat_installations') AS installation")).rows,[{installation:null}]);
    await migrate(pool,'3103');
    const {rows:[legacy]}=await pool.query<{id:string}>(`
      INSERT INTO chat_installations(provider,name,app_id,client_id,tenant_id,bot_id)
      VALUES('slack','Ранее подключённый склад','A123WAREHOUSE','12345.67890','T123WAREHOUSE','U123WAREHOUSE') RETURNING id`);
    const {rows:[delivery]}=await pool.query<{id:string;available_at:Date}>(`
      WITH channel AS (
        INSERT INTO chat_conversations(installation_id,external_id,name) VALUES($1,'C123WAREHOUSE','Склад') RETURNING id
      ) INSERT INTO chat_deliveries(source_key,kind,conversation_id,state,attempt_count,available_at)
        SELECT 'legacy-reply','reply',id,'retrying',2,statement_timestamp()+interval '10 minutes' FROM channel
        RETURNING id,available_at`,[legacy!.id]);
    await migrate(pool);
    await seed(pool,true);
    assert.deepEqual((await pool.query('SELECT id,disabled_at,connected_at,slack_revision FROM chat_installations')).rows,
      [{id:legacy!.id,disabled_at:null,connected_at:null,slack_revision:0}]);
    assert.deepEqual((await pool.query('SELECT id,state,attempt_count,available_at FROM chat_deliveries')).rows,
      [{id:delivery!.id,state:'retrying',attempt_count:2,available_at:delivery!.available_at}]);
    assert.deepEqual(await snapshot(pool),before);
    const {rows}=await pool.query(`SELECT
      (SELECT count(*)::int FROM chat_installations) AS installations,
      (SELECT count(*)::int FROM chat_links) AS links,
      (SELECT count(*)::int FROM chat_subscriptions) AS subscriptions,
      (SELECT count(*)::int FROM chat_deliveries) AS deliveries`);
    assert.deepEqual(rows,[{installations:1,links:0,subscriptions:0,deliveries:1}]);
  } finally {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    await admin.end();
  }
});
