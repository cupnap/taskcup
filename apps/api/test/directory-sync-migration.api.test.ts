import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {test} from 'node:test';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {tokenHash} from '../src/core';
import {seed} from '../src/seed';
import {createTestServer} from './harness';
import {response} from './issues-fixture';

const snapshot = async (pool:Pool) => (await pool.query(`
  SELECT u.id,u.name,u.email,u.active,p.key,m.role,s.token_hash
  FROM users u JOIN project_members m ON m.user_id=u.id JOIN projects p ON p.id=m.project_id
  LEFT JOIN sessions s ON s.user_id=u.id WHERE u.email LIKE '%@taskcup.test' ORDER BY u.id,p.id`)).rows;

test('directory migrations preserve the seeded accounts, their issue history, an existing group grant and issued cookies',async t=>{
  const token = randomBytes(32).toString('hex');
  let before:unknown;
  let selected:{userId:string;groupId:string;projectId:string}|undefined;
  const server = await createTestServer(async()=>{
    const connection = new Pool({connectionString:process.env.DATABASE_URL});
    const values = Object.fromEntries((await readFile(resolve(__dirname,'../../../seed.env.example'),'utf8')).trim().split('\n')
      .filter(line=>line.startsWith('DEMO_')).map(line=>line.split('=',2)));
    const oldAdmin = process.env.DEMO_ADMIN_PASSWORD;
    const oldUser = process.env.DEMO_USER_PASSWORD;
    try {
      process.env.DEMO_ADMIN_PASSWORD = values.DEMO_ADMIN_PASSWORD!;
      process.env.DEMO_USER_PASSWORD = values.DEMO_USER_PASSWORD!;
      await seed(connection);
      const {rows:[record]} = await connection.query<{userId:string;groupId:string;projectId:string}>(`
        WITH new_group AS (INSERT INTO permission_groups(name) VALUES('Прежняя группа') RETURNING id),
        person AS (SELECT id FROM users WHERE email='vera@taskcup.test'),
        membership AS (INSERT INTO permission_group_members(group_id,user_id) SELECT g.id,u.id FROM new_group g,person u)
        SELECT u.id AS "userId",g.id AS "groupId",p.id AS "projectId" FROM person u,new_group g,projects p WHERE p.key='OPS'`);
      selected = record!;
      await connection.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",
        [selected.userId,tokenHash(token)]);
      await connection.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
        SELECT p.id,1,t.id,s.id,r.id,'Сохранить доступ команды эксплуатации',$2 FROM projects p
        JOIN issue_types t ON t.project_id=p.id AND t.is_default
        JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
        CROSS JOIN issue_priorities r WHERE p.id=$1 AND r.is_default`,[selected.projectId,selected.userId]);
      before = await snapshot(connection);
    } finally {
      if (oldAdmin===undefined) delete process.env.DEMO_ADMIN_PASSWORD;
      else process.env.DEMO_ADMIN_PASSWORD = oldAdmin;
      if (oldUser===undefined) delete process.env.DEMO_USER_PASSWORD;
      else process.env.DEMO_USER_PASSWORD = oldUser;
      await connection.end();
    }
    return createApp();
  },undefined,'3550');
  t.after(()=>server.close());
  assert.ok(selected);
  assert.deepEqual(await snapshot(server.db.pool),before);
  assert.deepEqual((await server.db.pool.query('SELECT group_id FROM permission_effective_groups($1)',[selected.userId])).rows,
    [{group_id:selected.groupId}]);
  const headers = {cookie:'taskcup_session='+token};
  assert.equal((await response<{id:string}>(await fetch(server.base+'/profile',{headers}),200)).id,selected.userId);
  const issue = await response<{title:string}>(await fetch(server.base+'/issues/OPS-1',{headers}),200);
  assert.equal(issue.title,'Сохранить доступ команды эксплуатации');
});

test('a live SCIM deactivation budget still blocks requests after upgrading to rolling events',async t=>{
  const token = 'trk_'+randomBytes(32).toString('base64url');
  let personId = '';
  const server = await createTestServer(async()=>{
    const connection = new Pool({connectionString:process.env.DATABASE_URL});
    try {
      const {rows:[person]} = await connection.query<{id:string}>(`
        WITH service AS (
          INSERT INTO users(email,name,service_account) VALUES('sync@service.invalid','Кадровая система',true) RETURNING id
        ), credential AS (
          INSERT INTO api_tokens(owner_id,name,scopes,expires_at,token_hash)
          SELECT id,'Provisioning',ARRAY['directory:provision'],now()+interval '1 day',$1 FROM service
        ), source AS (
          INSERT INTO directory_sync_sources(name,provider,config,enabled,service_account_id,max_deactivation_percent)
          SELECT 'Кадровый каталог','scim','{}',true,id,20 FROM service RETURNING id
        ), accounts AS (
          INSERT INTO users(email,name,active) VALUES
            ('left@corp.test','Бывший сотрудник',false),('remaining@corp.test','Дежурный инженер',true)
          RETURNING id,active,email
        ), owned AS (
          INSERT INTO directory_sync_users(source_id,user_id,external_id)
          SELECT source.id,accounts.id,accounts.email FROM source,accounts
        ), budget AS (
          INSERT INTO directory_sync_scim_deactivation_budget(source_id,reset_at,baseline,used)
          SELECT id,now()+interval '12 hours',5,1 FROM source RETURNING source_id
        ), spent AS (
          INSERT INTO directory_sync_scim_deactivations(source_id,user_id)
          SELECT budget.source_id,accounts.id FROM budget,accounts WHERE NOT accounts.active
        )
        SELECT id FROM accounts WHERE active`,[tokenHash(token)]);
      personId = person!.id;
    } finally {
      await connection.end();
    }
    return createApp();
  },undefined,'3555');
  t.after(()=>server.close());
  const request = () => fetch(server.base+'/scim/v2/Users/'+personId,{method:'PATCH',
    headers:{authorization:'Bearer '+token,'content-type':'application/scim+json'},
    body:JSON.stringify({schemas:['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations:[{op:'replace',path:'active',value:false}]}),
  });
  const refusal = await response<{scimType?:string;detail:string}>(await request(),409);
  assert.equal(refusal.scimType,undefined);
  assert.match(refusal.detail,/deactivation limit/i);
  await server.db.pool.query("UPDATE directory_sync_deactivation_events SET occurred_at=now()-interval '25 hours'");
  assert.equal((await response<{active:boolean}>(await request(),200)).active,false);
});
