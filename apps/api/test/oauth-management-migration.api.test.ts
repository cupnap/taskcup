import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';
import {legacyColumns} from './fixtures/legacy-columns';

const tables = ['users','projects','project_members','issues','sessions','api_tokens','webhook_subscriptions'];

async function snapshot(pool:Pool, columns: Map<string,string>) {
  const result:Record<string,unknown> = {};
  for (const table of tables) {
    const projection = columns.get(table)!;
    result[table]=(await pool.query(`SELECT to_jsonb(legacy) AS data
      FROM (SELECT ${projection} FROM ${table}) legacy ORDER BY data`)).rows;
  }
  return result;
}

test('2200–2249 preserve the real demo seed, legacy credentials, subscriptions and existing issues',async()=>{
  const target = new URL(process.env.DATABASE_URL!);
  assert.ok(target.pathname.endsWith('_test'));
  const admin = new Pool({connectionString:target.toString()});
  const name = 'taskcup_case_'+randomUUID().replaceAll('-','');
  target.pathname='/'+name;
  const pool = new Pool({connectionString:target.toString()});
  try {
    await admin.query('CREATE DATABASE '+name);
    await migrate(pool,'2200');
    await promisify(execFile)('pnpm',['run','seed'],{cwd:join(__dirname,'..'),timeout:30_000,env:{
      ...process.env,DATABASE_URL:target.toString(),DEMO_ADMIN_PASSWORD:'test-admin-password',DEMO_USER_PASSWORD:'test-user-password',
    }});
    await pool.query(`INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id)
      SELECT p.id,1,'Существующий заказ',t.id,s.id,r.id,p.lead_id FROM projects p
      JOIN issue_types t ON t.project_id=p.id AND t.is_default JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default`);
    const {rows:[owner]}=await pool.query<{id:string}>("SELECT id FROM users WHERE email='maria@taskcup.test'");
    await pool.query("INSERT INTO api_tokens(owner_id,name,scopes,token_hash,expires_at) VALUES($1,'Старый импорт','{read}',repeat('a',64),now()+interval '1 day')",[owner!.id]);
    await pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,repeat('b',64),now()+interval '1 day')",[owner!.id]);
    await pool.query(`INSERT INTO webhook_subscriptions(project_id,owner_id,actor_id,name,url,events,tql,state)
      SELECT p.id,$1,$1,'Состояние заказа','https://old.example.test/hook','{issue.created}','', 'active' FROM projects p WHERE key='MOB'`,[owner!.id]);
    const columns = new Map<string,string>();
    for (const table of tables) columns.set(table,await legacyColumns(pool,table));
    const before=await snapshot(pool,columns);
    assert.equal((before.issues as unknown[]).length,2);
    assert.equal((before.webhook_subscriptions as unknown[]).length,1);
    await migrate(pool,'2214');
    assert.deepEqual(await snapshot(pool,columns),before);
    assert.deepEqual((await pool.query('SELECT approval_required,allowed_domains FROM oauth_policy')).rows,[{approval_required:false,allowed_domains:[]}]);
    assert.equal((await pool.query('SELECT FROM oauth_live_grants')).rowCount,0);
    assert.equal((await pool.query('SELECT FROM oauth_clients')).rowCount,0);
    assert.equal((await pool.query('SELECT FROM webhook_subscriptions WHERE oauth_grant_id IS NOT NULL OR oauth_expires_at IS NOT NULL')).rowCount,0);
    const dcr=randomUUID(),approved=randomUUID(),manual=randomUUID();
    await pool.query(`INSERT INTO oauth_clients(id,owner_id,name,redirect_uris,domains,scopes,auth_method,distributed,approved)
      SELECT id,$4,'Склад','{https://warehouse.test/callback}','{warehouse.test}','{read}','none',true,id=$2
      FROM unnest(ARRAY[$1,$2,$3]::uuid[]) id`,[dcr,approved,manual,owner!.id]);
    await pool.query(`INSERT INTO audit_entries(actor_id,via,action,object_id,method,route,user_agent)
      SELECT $1,'token','oauth.register',id,'POST','/oauth/register','node' FROM unnest($2::uuid[]) id`,[owner!.id,[dcr,approved]]);
    const {rows:[other]}=await pool.query<{id:string}>('SELECT id FROM users WHERE active AND id<>$1 LIMIT 1',[owner!.id]);
    await pool.query(`INSERT INTO oauth_grants(client_id,user_id,scopes)
      SELECT c.id,u.id,'{read}' FROM oauth_clients c CROSS JOIN unnest($1::uuid[]) u(id)`,[[owner!.id,other!.id]]);
    await migrate(pool);
    await migrate(pool);
    assert.deepEqual(await snapshot(pool,columns),before);
    assert.deepEqual((await pool.query('SELECT oauth_trigger FROM webhook_subscriptions')).rows,[{oauth_trigger:null}]);
    const visibility=await pool.query<{id:string;dynamic_registration:boolean;distributed:boolean}>(
      'SELECT id,dynamic_registration,distributed FROM oauth_clients');
    assert.deepEqual(visibility.rows.find(c=>c.id===dcr),{id:dcr,dynamic_registration:true,distributed:false});
    assert.deepEqual(visibility.rows.find(c=>c.id===approved),{id:approved,dynamic_registration:true,distributed:true});
    assert.deepEqual(visibility.rows.find(c=>c.id===manual),{id:manual,dynamic_registration:false,distributed:true});
    assert.deepEqual((await pool.query('SELECT client_id,user_id FROM oauth_grants WHERE revoked_at IS NOT NULL')).rows,
      [{client_id:dcr,user_id:other!.id}]);
  } finally {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    await admin.end();
  }
});
