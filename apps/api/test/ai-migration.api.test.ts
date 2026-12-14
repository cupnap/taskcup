import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';
import {seed} from '../src/seed';
import {legacyColumns} from './fixtures/legacy-columns';

async function snapshot(db:Pool,issueFields:string,commentFields:string) {
  const {rows:[row]}=await db.query(`SELECT
    (SELECT jsonb_agg(jsonb_build_array(id,key,name,lead_id) ORDER BY key) FROM projects) AS projects,
    (SELECT jsonb_agg(jsonb_build_array(id,name,active) ORDER BY id) FROM users WHERE email LIKE '%@taskcup.test') AS users,
    (SELECT jsonb_agg(to_jsonb(i) ORDER BY id) FROM (SELECT ${issueFields} FROM issues) i) AS issues,
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM (SELECT ${commentFields} FROM issue_comments) c) AS comments`);
  return row;
}

test('AI migrations preserve the real demo seed, issue descriptions and comments and start disabled',async ()=>{
  const url=new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin=new Pool({connectionString:url.href});
  const name='taskcup_case_'+randomUUID().replaceAll('-','');
  url.pathname='/'+name;
  const db=new Pool({connectionString:url.href});
  const previousAdmin=process.env.DEMO_ADMIN_PASSWORD;
  const previousUser=process.env.DEMO_USER_PASSWORD;
  process.env.DEMO_ADMIN_PASSWORD='demo-admin-password-for-test';
  process.env.DEMO_USER_PASSWORD='demo-user-password-for-test';
  try {
    await admin.query('CREATE DATABASE '+name);
    await migrate(db,'2950');
    await seed(db);
    const {rows:[issue]}=await db.query<{id:string;author_id:string}>(`
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,description)
      SELECT p.id,1,t.id,s.id,r.id,'Перепроверить отчёт о доставке',p.lead_id,'Описание, сохранённое до обновления'
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default CROSS JOIN issue_priorities r
      WHERE p.key='MOB' AND r.is_default RETURNING id,author_id`);
    assert.ok(issue);
    await db.query('INSERT INTO issue_comments(issue_id,author_id,body) VALUES($1,$2,$3)',
      [issue.id,issue.author_id,'Сверить большие выгрузки с партнёрами ' + 'до публикации. '.repeat(100)]);
    const issueFields=await legacyColumns(db,'issues');
    const commentFields=await legacyColumns(db,'issue_comments');
    const before=await snapshot(db,issueFields,commentFields);
    assert.equal(before.projects.length,2);
    assert.equal(before.users.length,4);
    assert.equal(before.issues.length,1);
    assert.equal(before.comments.length,1);
    assert.equal((await db.query("SELECT to_regclass('ai_settings') AS name")).rows[0].name,null);
    await migrate(db,'2956');
    assert.deepEqual(await snapshot(db,issueFields,commentFields),before);
    assert.deepEqual((await db.query("SELECT enabled,features,provider FROM ai_settings WHERE singleton")).rows,
      [{enabled:false,features:[],provider:null}]);
    assert.equal((await db.query('SELECT FROM ai_jobs')).rowCount,0);
    await db.query("INSERT INTO ai_monthly_site_usage(month,credits) VALUES('2026-11-01',1)");
    await db.query("INSERT INTO ai_monthly_user_usage(month,user_id,credits) VALUES('2026-11-01',$1,1)",[issue.author_id]);
    const {rows:[job]}=await db.query<{id:string}>(`
      INSERT INTO ai_jobs(user_id,credential,feature,settings_version,month,status,charged,attempts)
      VALUES($1,'{}','definition',1,'2026-11-01','sending',true,1) RETURNING id`,[issue.author_id]);
    await migrate(db);
    assert.deepEqual(await snapshot(db,issueFields,commentFields),before);
    assert.deepEqual((await db.query('SELECT status,charged,attempts,reservation_released FROM ai_jobs WHERE id=$1',[job!.id])).rows,
      [{status:'sending',charged:true,attempts:1,reservation_released:false}]);
    assert.deepEqual((await db.query('SELECT credits FROM ai_monthly_user_usage WHERE user_id=$1',[issue.author_id])).rows,[{credits:1}]);
    const {rows:[turn]}=await db.query<{id:string}>(`WITH job AS (
      INSERT INTO ai_jobs(user_id,credential,feature,settings_version,month)
      VALUES($1,'{}','chat',1,'2026-11-01') RETURNING id,user_id
    ) INSERT INTO ai_chat_turns(id,owner_id,conversation_id)
      SELECT id,user_id,gen_random_uuid() FROM job RETURNING id`,[issue.author_id]);
    assert.ok(turn);
    await db.query('DELETE FROM ai_jobs WHERE id=$1',[turn.id]);
    assert.equal((await db.query('SELECT FROM ai_chat_turns WHERE id=$1',[turn.id])).rowCount,0);
  } finally {
    if (previousAdmin===undefined) delete process.env.DEMO_ADMIN_PASSWORD;
    else process.env.DEMO_ADMIN_PASSWORD=previousAdmin;
    if (previousUser===undefined) delete process.env.DEMO_USER_PASSWORD;
    else process.env.DEMO_USER_PASSWORD=previousUser;
    await db.end();
    try { await admin.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)'); } finally { await admin.end(); }
  }
});
