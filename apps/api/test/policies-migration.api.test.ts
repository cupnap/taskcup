import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';
import {legacyColumns} from './fixtures/legacy-columns';

test('policy migrations preserve demo projects, issues, credentials, group grants and existing security decisions',async ()=>{
  const url=new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const control=new Pool({connectionString:url.href});
  const name='taskcup_before_policies_'+randomUUID().replaceAll('-','');
  url.pathname='/'+name;
  const db=new Pool({connectionString:url.href});
  const snapshot=async (issueColumns: string)=>({
    users:(await db.query('SELECT id,email,name,password_hash,status,sysadmin FROM users ORDER BY id')).rows,
    projects:(await db.query('SELECT id,name,key,permission_scheme_id,lead_id FROM projects ORDER BY id')).rows,
    issues:(await db.query('SELECT '+issueColumns+' FROM issues ORDER BY id')).rows,
    members:(await db.query('SELECT * FROM project_members ORDER BY project_id,user_id')).rows,
    sessions:(await db.query(`SELECT to_jsonb(s)-ARRAY['directory_revision','directory_source_id','previous_login_at','query_legacy_login_copied'] AS session,
      account_session_live(s) AS valid,account_session_expiry(s,p) AS deadline
      FROM sessions s CROSS JOIN account_security_policy p ORDER BY s.id`)).rows,
    tokens:(await db.query('SELECT t.*,sso_personal_tokens_allowed(owner_id) AS allowed FROM api_tokens t ORDER BY t.id')).rows,
    decisions:(await db.query(`SELECT u.id,sso_local_allowed(u) AS local,account_requires_mfa(u.id) AS mfa
      FROM users u ORDER BY id`)).rows,
  });
  try {
    await control.query('CREATE DATABASE '+name);
    await migrate(db,'2050');
    assert.equal((await db.query("SELECT to_regclass('policy_settings') AS id")).rows[0].id,null);
    const seed=(await readFile(join(__dirname,'../../../seed.env.example'),'utf8')).trim().split('\n');
    await promisify(execFile)(process.execPath,['--import','tsx',join(__dirname,'../src/seed.ts')],{
      env:{...process.env,...Object.fromEntries(seed.map(line=>line.split('='))),DATABASE_URL:url.href},
    });
    await db.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
      SELECT p.id,1,t.id,s.id,r.id,'Сверить доступ до переноса',p.lead_id FROM projects p
      JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default CROSS JOIN issue_priorities r WHERE r.is_default`);
    await db.query(`WITH g AS (INSERT INTO permission_groups(name) VALUES('Защищённая смена') RETURNING id),
      mfa AS (INSERT INTO account_security_mfa_groups SELECT id FROM g),
      sso AS (INSERT INTO sso_required_groups SELECT id FROM g)
      INSERT INTO permission_group_members SELECT g.id,u.id FROM g,users u WHERE u.email='maria@taskcup.test'`);
    await db.query('UPDATE sso_policy SET block_personal_tokens=true');
    await db.query("INSERT INTO sessions(user_id,token_hash,expires_at) SELECT id,id::text,now()+interval '12 hours' FROM users");
    await db.query(`INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at)
      SELECT id,id::text,'Сборка',ARRAY['read'],now()+interval '30 days' FROM users`);
    const issueColumns=await legacyColumns(db,'issues');
    const before=await snapshot(issueColumns);
    assert.deepEqual([before.users.length,before.projects.length,before.issues.length,before.members.length],[4,2,2,8]);
    assert.equal(before.tokens.filter(row=>!row.allowed).length,1);
    assert.equal(before.sessions.filter(row=>!row.valid).length,1);
    await migrate(db);
    assert.deepEqual(await snapshot(issueColumns),before);
    assert.equal((await db.query('SELECT FROM projects WHERE classification IS NULL')).rowCount,2);
    assert.equal((await db.query('SELECT FROM policy_guests')).rowCount,0);
    assert.deepEqual((await db.query('SELECT anonymous,ip_allowlist,outgoing_domains,data_rules,authentication_rules FROM policy_settings')).rows,
      [{anonymous:false,ip_allowlist:[],outgoing_domains:[],data_rules:[],authentication_rules:[]}]);
  } finally {
    await db.end();
    await control.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    await control.end();
  }
});
