import assert from 'node:assert/strict';
import {test} from 'node:test';
import {actionRules,actions,type Action,type PermissionScheme} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {createTestServer} from './harness';
import {issueFixture,response} from './issues-fixture';

const ecosystemActions=actions.filter(action=>/^(crm|incidents|peer-sync)\./.test(action)).sort();

test('rollback readers see only legacy grants while upgraded schemes retain every ecosystem grant and explicit denial',async t=>{
  const server=await createTestServer(undefined,undefined,'4059',async db=>{
    await db.query(`INSERT INTO permission_rules(scheme_id,action,principals)
      SELECT s.id,a,CASE WHEN a='crm.notes.view' THEN '{}'::text[] ELSE ARRAY['role:viewer'] END
      FROM permission_schemes s CROSS JOIN unnest($1::text[]) a`,[ecosystemActions]);
  });
  t.after(server.close);
  const {pool}=server.db;
  assert.deepEqual((await pool.query('SELECT DISTINCT action FROM permission_rules WHERE action=ANY($1) ORDER BY action',[ecosystemActions])).rows,[]);
  assert.deepEqual((await pool.query(`SELECT DISTINCT action,principals FROM project_permission_rules
    WHERE action=ANY($1) ORDER BY action`,[ecosystemActions])).rows,ecosystemActions.map(action=>({
    action,principals:action==='crm.notes.view'?[]:['role:viewer'],
  })));
  await server.db.transaction(async ({client})=>{
    await client.query("SET LOCAL taskcup.ecosystem_permissions='off'");
    assert.deepEqual((await client.query('SELECT DISTINCT action FROM project_permission_rules WHERE action=ANY($1)',[ecosystemActions])).rows,[]);
  });
  const {rows:[scheme]}=await pool.query<{id:string}>("INSERT INTO permission_schemes(name) VALUES('После отката') RETURNING id");
  assert.deepEqual((await pool.query(`SELECT action,principals FROM project_permission_rules
    WHERE scheme_id=$1 AND action=ANY($2) ORDER BY action`,[scheme!.id,ecosystemActions])).rows,
  ecosystemActions.map(action=>({
    action,principals:[...actionRules[action].roles!.map(role=>'role:'+role),'sysadmin'],
  })));
});

test('ecosystem grants follow the project role and retain restrictions when a scheme is edited and copied',async t=>{
  const f=await issueFixture(t);
  const issue=await response<{key:string}>(await f.request(f.admin,f.list,'POST',{title:'Счёт и документы клиента'}),201);
  const project='/projects/'+f.main.id;
  for (const [person,expected] of [
    [f.admin,ecosystemActions],
    [f.member,['crm.notes.view','crm.use','incidents.zoom.manage','peer-sync.view']],
    [f.viewer,['peer-sync.view']],
  ] as const) {
    for (const path of [project,'/issues/'+issue.key]) {
      const {actions}=await response<{actions:Action[]}>(await f.request(person,path),200);
      assert.deepEqual(actions.filter(a=>ecosystemActions.includes(a)).sort(),expected);
    }
  }
  const {scheme}=await response<{scheme:PermissionScheme}>(await f.request(f.admin,project+'/permissions'),200);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {rows:[group]}=await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Группа поддержки') RETURNING id");
  const {rows:[service]}=await f.db.pool.query<{id:string}>(`INSERT INTO users(name,email,service_account)
    VALUES('Синхронизация','ecosystem-service@example.test',true) RETURNING id`);
  const principals=['group:'+group!.id];
  const endpoint='/permissions/schemes';
  const changed=await response<PermissionScheme>(await f.request(f.admin,endpoint+'/'+scheme.id,'PATCH',{
    version:scheme.version,rules:{'crm.notes.view':principals,'peer-sync.view':[]},
  }),200);
  const copy=await response<PermissionScheme>(await f.request(f.admin,endpoint,'POST',{
    sourceId:changed.id,name:'Поддержка филиала',
  }),201);
  assert.deepEqual(copy.rules,changed.rules);
  await response(await f.request(f.admin,project+'/permissions','PUT',{schemeId:copy.id}),200);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group!.id,f.viewer.id]);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group!.id,service!.id]);
  const readActions=async (user:typeof f.member)=>(await response<{actions:string[]}>(
    await f.request(user,'/issues/'+issue.key),200)).actions;
  assert.ok((await readActions(f.viewer)).includes('crm.notes.view'));
  assert.ok(!(await readActions(f.member)).includes('crm.notes.view'));
  assert.ok(!(await readActions(f.viewer)).includes('peer-sync.view'));
  const canReadNotes=()=>f.app.get(AccessService).can({id:service!.id,sessionId:'',sysadmin:false},
    'crm.notes.view',{projectId:f.main.id});
  assert.equal(await canReadNotes(),true,'an explicit scheme grant admits a service account to the project');
  await f.db.pool.query('DELETE FROM permission_groups WHERE id=$1',[group!.id]);
  assert.equal(await canReadNotes(),false);
  const latest=await response<{scheme:PermissionScheme}>(await f.request(f.admin,project+'/permissions'),200);
  assert.deepEqual(latest.scheme.rules['crm.notes.view'],[]);
  assert.equal(latest.scheme.version,copy.version+1);
});
