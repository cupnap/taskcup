import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';
import {seed} from '../src/seed';

test('upgrading to Figma preserves seeded issues and adds no ordering state or locks',async t=>{
  const url=new URL(process.env.DATABASE_URL!);
  assert.match(url.pathname,/_test$/);
  const admin=new Pool({connectionString:url.href});
  const name='taskcup_case_'+randomUUID().replaceAll('-','');
  url.pathname='/'+name;
  const pool=new Pool({connectionString:url.href});
  t.after(async()=>{
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    await admin.end();
  });
  for (const key of ['DEMO_ADMIN_PASSWORD','DEMO_USER_PASSWORD']) {
    const previous=process.env[key];
    process.env[key]=randomUUID();
    t.after(()=>{
      if (previous===undefined) delete process.env[key];
      else process.env[key]=previous;
    });
  }
  await admin.query('CREATE DATABASE '+name);
  await migrate(pool,'4179');
  await seed(pool);
  await pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
    SELECT p.id,1,t.id,s.id,r.id,'Проверить накладную · '||p.key,p.lead_id FROM projects p
    JOIN issue_types t ON t.project_id=p.id AND t.is_default
    JOIN issue_statuses s ON s.project_id=p.id AND s.is_default CROSS JOIN issue_priorities r WHERE r.is_default`);
  const snapshot=async()=> (await pool.query('SELECT id,project_id,number,title,updated_at FROM issues ORDER BY id')).rows;
  const before=await snapshot();
  assert.equal(before.length,2);
  await migrate(pool);
  assert.deepEqual(await snapshot(),before);
  assert.equal((await pool.query("SELECT FROM taskcup_migrations WHERE name ~ '^418[3-6]_'")).rowCount,0);

  await t.test('independent Repeatable Read writes take no projection lock',async()=>{
    const writers=await Promise.all(before.map(()=>pool.connect()));
    try {
      for (const [index,writer] of writers.entries()) {
        await writer.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        assert.equal((await writer.query('UPDATE issues SET updated_at=clock_timestamp() WHERE id=$1',[before[index]!.id])).rowCount,1);
      }
      for (const writer of writers) {
        const {rows}=await writer.query(`SELECT mode FROM pg_locks WHERE pid=pg_backend_pid()
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND relation=to_regclass('query_plugin_issue_order_state')`);
        assert.deepEqual(rows,[],'an issue write must not acquire a lock on the former shared state');
      }
    } finally {
      for (const writer of writers) { await writer.query('ROLLBACK'); writer.release(); }
    }
  });

  await t.test('no temporary index, tables, trigger function, or issue triggers were installed',async()=>{
    const {rows}=await pool.query(`SELECT to_regclass('issues_query_updated_order')::text AS idx,
      to_regclass('query_plugin_issue_order')::text AS projection,
      to_regclass('query_plugin_issue_order_state')::text AS state,
      to_regprocedure('query_sync_plugin_issue_order()')::text AS sync,
      ARRAY(SELECT tgname::text FROM pg_trigger WHERE tgrelid='issues'::regclass
        AND tgname LIKE 'query_plugin_issue_order_%' ORDER BY tgname) AS triggers`);
    assert.deepEqual(rows,[{idx:null,projection:null,state:null,sync:null,triggers:[]}]);
  });
});
