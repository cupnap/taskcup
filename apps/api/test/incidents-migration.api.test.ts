import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {Database} from '../src/core';
import {migrate} from '../src/migrate';
import {seed} from '../src/seed';
import {createTestServer} from './harness';

async function snapshot(pool:Pool) {
  return (await pool.query(`
    SELECT p.id AS project_id,p.key,p.name,i.id,i.number,i.title,i.description,i.type_id,i.status_id,
      l.id AS link_id,l.global_id,l.data
    FROM projects p LEFT JOIN issues i ON i.project_id=p.id
    LEFT JOIN issue_remote_links l ON l.issue_id=i.id ORDER BY p.key,i.number,l.id`)).rows;
}

test('ecosystem migrations preserve demo projects, an existing issue and its remote links',async t=>{
  let before:Awaited<ReturnType<typeof snapshot>>=[];
  const server=await createTestServer(async()=>{
    const app=await createApp();
    const db=app.get(Database);
    const variables={DEMO_ADMIN_PASSWORD:'migration-admin-password',DEMO_USER_PASSWORD:'migration-user-password'};
    const previous=new Map(Object.keys(variables).map(key=>[key,process.env[key]]));
    Object.assign(process.env,variables);
    try {
      await seed(db.pool);
    } finally {
      for (const [key,value] of previous) {
        if (value===undefined) delete process.env[key];
        else process.env[key]=value;
      }
    }
    const {rows:[issue]}=await db.pool.query<{id:string}>(`
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,description,author_id)
      SELECT p.id,27,t.id,s.id,r.id,'Поддержка мобильного кабинета','Обсуждение с дежурной сменой',p.lead_id
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default
      WHERE p.key='MOB' RETURNING id`);
    assert.ok(issue);
    await db.pool.query('INSERT INTO issue_remote_links(issue_id,global_id,data) VALUES($1,$2,$3)',[
      issue.id,'legacy-reference',{globalId:'legacy-reference',object:{url:'https://support.example.test/27',title:'Обращение в поддержку'}},
    ]);
    before=await snapshot(db.pool);
    assert.equal(before.length,2);
    return app;
  },undefined,'4050');
  t.after(server.close);
  assert.deepEqual(await snapshot(server.db.pool),before);
  assert.equal((await server.db.pool.query('SELECT 1 FROM incident_connections')).rowCount,0);
  assert.equal((await server.db.pool.query('SELECT 1 FROM peer_sites')).rowCount,0);
  assert.equal((await server.db.pool.query('SELECT 1 FROM incident_zoom_meetings')).rowCount,0);
  assert.equal((await server.db.pool.query('SELECT 1 FROM crm_records')).rowCount,0);
  assert.equal((await server.db.pool.query('SELECT 1 FROM peer_sync_bindings')).rowCount,0);
  const {rows:indexes}=await server.db.pool.query<{relname:string;indisvalid:boolean}>(`
    SELECT relname,indisvalid FROM pg_index JOIN pg_class ON oid=indexrelid
    WHERE relname IN ('bulk_task_dead_letter_idx','bulk_task_outbox_idx') ORDER BY relname`);
  assert.deepEqual(indexes,[
    {relname:'bulk_task_dead_letter_idx',indisvalid:true},
    {relname:'bulk_task_outbox_idx',indisvalid:true},
  ]);
  await t.test('canonical index migrations also accept the previous migration records',async()=>{
    const {pool}=server.db;
    await pool.query(`
      UPDATE taskcup_migrations SET name=CASE name
        WHEN '2102_bulk_task_outbox_concurrent.sql' THEN '4085_incidents_bulk_task_outbox_concurrent.sql'
        ELSE '4086_incidents_bulk_task_dead_letter_concurrent.sql' END
      WHERE name IN ('2102_bulk_task_outbox_concurrent.sql','2103_bulk_task_dead_letter_concurrent.sql')`);
    await migrate(pool, undefined, {maintenance: true});
    const {rows}=await pool.query(`
      SELECT relname,indisvalid FROM pg_index JOIN pg_class ON oid=indexrelid
      WHERE relname IN ('bulk_task_dead_letter_idx','bulk_task_outbox_idx') ORDER BY relname`);
    assert.deepEqual(rows,indexes);
    assert.deepEqual(await snapshot(pool),before);
  });
});
