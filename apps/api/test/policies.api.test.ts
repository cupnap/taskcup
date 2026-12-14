import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {AccessPolicySettings} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';

test('policy settings preserve existing access, require a system administrator and reject stale edits',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const path='/admin/policies';
  const before=await response<AccessPolicySettings>(await f.request(f.admin,path),200);
  assert.equal(before.anonymous,false);
  assert.deepEqual(before.dataRules,[]);
  assert.equal((await f.request(f.member,path)).status,403);
  const save=(body:unknown)=>f.request(f.admin,path,'PUT',body);
  assert.equal((await save({...before,ipAllowlist:['999.1.1.1']})).status,400);
  assert.equal((await save({...before,outgoingDomains:['https://источник.example.test/']})).status,400);
  assert.equal((await save({...before,ipAllowlist:['127.0.0.1','fe80::1%eth0']})).status,400);
  const rule={name:'Защита финансового отдела',blocks:['export','mcp'],projectIds:[randomUUID()],classifications:[],exceptProjectIds:[]};
  assert.equal((await save({...before,dataRules:[rule]})).status,404);
  assert.equal((await save({...before,dataRules:[{...rule,projectIds:[],name:'Беларусь\u0000'}]})).status,400);
  const after=await response<AccessPolicySettings>(await save({...before,anonymous:true}),200);
  assert.equal(after.version,before.version+1);
  assert.equal((await save(before)).status,409);
  assert.deepEqual(await response(await f.request(f.admin,path),200),after);
});

test('guest assignment preserves the final permissions administrator of every affected project',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const isolated=await f.project('SILO',f.outsider);
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['role:admin'] WHERE action='permissions.manage'");
  const path='/admin/policies/guests/'+f.outsider.id;
  assert.equal((await f.request(f.admin,path,'PUT',{projectId:f.main.id})).status,409);
  assert.equal((await response<{projectId:string|null}>(await f.request(f.admin,path),200)).projectId,null);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[isolated.id,f.member.id]);
  assert.equal((await f.request(f.admin,path,'PUT',{projectId:f.main.id})).status,200);
});
