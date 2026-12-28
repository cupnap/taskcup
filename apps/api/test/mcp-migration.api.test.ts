import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';

test('MCP migrations preserve seeded projects and audit rows and keep the twenty newest legacy sessions per credential',async()=>{
  const target=new URL(process.env.DATABASE_URL!);
  assert.ok(target.pathname.endsWith('_test'));
  const admin=new Pool({connectionString:target.href});
  const dbName='taskcup_case_'+randomUUID().replaceAll('-','');
  target.pathname='/'+dbName;
  const pool=new Pool({connectionString:target.href});
  const snapshot=async()=>{
    const rows=[];
    for(const table of ['users','projects','issues','audit_entries'])
      rows.push((await pool.query('SELECT to_jsonb(t) AS data FROM '+table+' t ORDER BY id')).rows);
    return rows;
  };
  try{
    await admin.query('CREATE DATABASE '+dbName);
    await migrate(pool,'2350');
    await promisify(execFile)('pnpm',['run','seed'],{cwd:join(__dirname,'..'),timeout:30000,env:{...process.env,
      DATABASE_URL:target.href,DEMO_ADMIN_PASSWORD:'test-admin-password',DEMO_USER_PASSWORD:'test-user-password'}});
    await pool.query(`INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id)
      SELECT p.id,1,'Проверить маршрут',t.id,s.id,r.id,p.lead_id FROM projects p
      JOIN issue_types t ON t.project_id=p.id AND t.is_default JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default`);
    await pool.query(`INSERT INTO audit_entries(actor_id,via,action,method,route,user_agent)
      SELECT id,'session','project.create','POST','/projects','other' FROM users ORDER BY id LIMIT 1`);
    const before=await snapshot();
    assert.ok(before[2]!.length>=1);
    await migrate(pool,'2352');
    const credential=randomUUID();
    await pool.query(`INSERT INTO mcp_sessions(id,owner_id,credential,version,expires_at)
      SELECT gen_random_uuid(),(SELECT id FROM users ORDER BY id LIMIT 1),$1,'2025-11-25',now()+n*interval '1 hour'
      FROM generate_series(1,22) n`,[credential]);
    const newest=(await pool.query('SELECT id FROM mcp_sessions WHERE credential=$1 ORDER BY expires_at DESC LIMIT 20',[credential])).rows;
    await migrate(pool,'2354');
    const {rows:legacy}=await pool.query<{id:string;approved:boolean}>(`INSERT INTO oauth_clients
      (name,redirect_uris,domains,scopes,auth_method,dynamic_registration,approved)
      SELECT 'Настольный клиент',ARRAY['http://localhost:39123/callback'],ARRAY['localhost'],ARRAY['read'],'none',true,approved
      FROM unnest(ARRAY[true,false]) approved RETURNING id,approved`);
    await pool.query(`INSERT INTO oauth_grants(client_id,user_id,scopes,resource)
      SELECT c.id,(SELECT id FROM users ORDER BY id LIMIT 1),c.scopes,'http://taskcup.test/mcp'
      FROM oauth_clients c WHERE c.id=ANY($1)`,[legacy.map(row=>row.id)]);
    await migrate(pool);
    await migrate(pool);
    assert.deepEqual((await pool.query('SELECT client_id FROM oauth_grants WHERE revoked_at IS NULL')).rows,
      [{client_id:legacy.find(c=>c.approved)!.id}]);
    assert.deepEqual((await pool.query('SELECT id FROM mcp_sessions WHERE credential=$1 ORDER BY expires_at DESC',[credential])).rows,newest);
    // Later migrations of other modules may add columns. Every value that existed before must survive unchanged.
    const after=await snapshot();
    assert.deepEqual(after.map((rows,table)=>rows.map((row,index)=>Object.fromEntries(
      Object.keys(before[table]![index]?.data ?? {}).map(key=>[key,(row.data as Record<string,unknown>)[key]])))),
    before.map(rows=>rows.map(row=>row.data)));
    const added=['http://localhost:*','https://insiders.vscode.dev'];
    assert.equal((await pool.query('SELECT FROM mcp_settings WHERE registration_origins @> $1',[added])).rowCount,1);
    assert.deepEqual((await pool.query('SELECT version,groups FROM mcp_settings')).rows,[{version:1,groups:['read','search','write']}]);
  }finally{
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS '+dbName+' WITH (FORCE)');
    await admin.end();
  }
});
