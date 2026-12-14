import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {DirectorySyncConflict,Page} from '@taskcup/shared';
import {issueFixture,rejected,response} from './issues-fixture';

test('directory conflict reports page through runs and let only system administrators link or skip the current collision',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query("UPDATE users SET email='analyst@example.test' WHERE id=$1",[f.outsider.id]);
  const {rows:[source]} = await f.db.pool.query<{id:string}>(`INSERT INTO directory_sync_sources(name,provider,config)
    VALUES('Штатный каталог','crowd','{}') RETURNING id`);
  const {rows:[run]} = await f.db.pool.query<{id:string}>(`INSERT INTO directory_sync_runs(source_id,source_revision,status,conflicts)
    VALUES($1,1,'succeeded',2) RETURNING id`,[source!.id]);
  const {rows:[account,system]} = await f.db.pool.query<{id:string;label:string}>(`
    INSERT INTO directory_sync_conflicts(source_id,run_id,kind,external_id,label,candidate_id)
    VALUES($1,$2,'user','analyst-149','analyst@example.test',$3),
      ($1,$2,'user','administrator-887','protected@example.test',$4) RETURNING id,label`,
  [source!.id,run!.id,f.outsider.id,f.admin.id]);
  const base = '/directory-sync/sources/'+source!.id;
  const report = base+'/runs/'+run!.id+'/conflicts';
  const resolve = (id:string) => base+'/conflicts/'+id;

  await rejected(await f.request(f.member,report),403,'FORBIDDEN');
  await rejected(await f.request(f.member,resolve(account!.id),'PUT',{resolution:'skip'}),403,'FORBIDDEN');
  const page = await response<Page<DirectorySyncConflict>>(await f.request(f.admin,report+'?limit=1'),200);
  assert.equal(page.items.length,1);
  assert.ok(page.nextCursor);
  const tail = await response<Page<DirectorySyncConflict>>(await f.request(f.admin,report+'?limit=1&cursor='+page.nextCursor),200);
  assert.equal(tail.items.length,1);
  assert.equal(tail.nextCursor,null);
  const items = [...page.items,...tail.items];
  assert.deepEqual(items.find(item=>item.id===account!.id),{
    id:account!.id,kind:'user',label:account!.label,candidate:{id:f.outsider.id,name:'Оператор Гобеленов'},resolution:null,actionable:true,
  });
  assert.equal(items.find(item=>item.id===system!.id)?.candidate,null);
  await rejected(await f.request(f.admin,base+'/runs/'+randomUUID()+'/conflicts'),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,base+'/runs/incomplete/conflicts'),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,report+'?cursor=unsigned'),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,resolve('wrong'),'PUT',{resolution:'skip'}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,resolve(randomUUID()),'PUT',{resolution:'skip'}),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,resolve(account!.id),'PUT',{resolution:'link'}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,resolve(system!.id),'PUT',{resolution:'link',candidateId:f.admin.id}),409,'DIRECTORY_CONFLICT_CANDIDATE');
  await rejected(await f.request(f.admin,resolve(account!.id),'PUT',{resolution:'link',candidateId:f.member.id}),409,'DIRECTORY_CONFLICT_CANDIDATE');
  await f.db.pool.query("UPDATE users SET email='renamed@example.test' WHERE id=$1",[f.outsider.id]);
  await rejected(await f.request(f.admin,resolve(account!.id),'PUT',{resolution:'link',candidateId:f.outsider.id}),409,'DIRECTORY_CONFLICT_CANDIDATE');
  await f.db.pool.query("UPDATE users SET email='analyst@example.test' WHERE id=$1",[f.outsider.id]);

  const {rows:[pending]} = await f.db.pool.query<{id:string}>(`INSERT INTO directory_sync_runs(source_id,source_revision,status)
    VALUES($1,1,'running') RETURNING id`,[source!.id]);
  await rejected(await f.request(f.admin,resolve(account!.id),'PUT',{resolution:'skip'}),409,'DIRECTORY_SYNC_BUSY');
  await f.db.pool.query("UPDATE directory_sync_runs SET status='failed' WHERE id=$1",[pending!.id]);

  const skipped = await response<DirectorySyncConflict>(await f.request(f.admin,resolve(system!.id),'PUT',{resolution:'skip'}),200);
  assert.equal(skipped.resolution,'skip');
  const linked = await response<DirectorySyncConflict>(await f.request(f.admin,resolve(account!.id),'PUT', {
    resolution:'link',candidateId:f.outsider.id,
  }),200);
  assert.equal(linked.resolution,'link');
  const runs = await response<Page<{id:string;conflicts:number}>>(await f.request(f.admin,base+'/runs'),200);
  assert.equal(runs.items.find(item=>item.id===run!.id)?.conflicts,2);
  const {rows:audit} = await f.db.pool.query<{object_id:string;route:string}>(`SELECT object_id,route FROM audit_entries
    WHERE action='directory-sync.manage' AND method='PUT' ORDER BY object_id`);
  assert.deepEqual(audit.map(entry=>entry.object_id),[account!.id,system!.id].sort());
  assert.ok(audit.every(entry=>!entry.route.includes('example.test')));

  const {rows:[newer]} = await f.db.pool.query<{id:string}>(`INSERT INTO directory_sync_runs(source_id,source_revision,status)
    VALUES($1,1,'succeeded') RETURNING id`,[source!.id]);
  await f.db.pool.query(`INSERT INTO directory_sync_conflicts(source_id,run_id,kind,external_id,label,candidate_id)
    VALUES($1,$2,'user','analyst-149','analyst@example.test',$3)`,[source!.id,newer!.id,f.outsider.id]);
  const historical = await response<Page<DirectorySyncConflict>>(await f.request(f.admin,report),200);
  assert.equal(historical.items.length,2);
  assert.ok(historical.items.every(item=>!item.actionable));
  await rejected(await f.request(f.admin,resolve(account!.id),'PUT',{resolution:'skip'}),409,'DIRECTORY_CONFLICT_STALE');
});

test('group conflict decisions are scoped to the source and require a system administration token',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {rows:[source,other]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO directory_sync_sources(name,provider,config) VALUES('Группы офиса','crowd','{}'),('Другой каталог','crowd','{}') RETURNING id`);
  const {rows:[group]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO permission_groups(name) VALUES('Инфраструктура') RETURNING id`);
  await f.db.pool.query("INSERT INTO permission_group_aliases(name,group_id) VALUES('Администраторы сети',$1)",[group!.id]);
  const {rows:[conflict]} = await f.db.pool.query<{id:string;run_id:string}>(`
    WITH run AS (
      INSERT INTO directory_sync_runs(source_id,source_revision,status,conflicts)
      VALUES($1,1,'succeeded',1) RETURNING id
    ) INSERT INTO directory_sync_conflicts(source_id,run_id,kind,external_id,label,candidate_id)
      SELECT $1,id,'group','network-support','Администраторы сети',$2 FROM run RETURNING id,run_id`,[source!.id,group!.id]);
  const sourcePath = '/directory-sync/sources/';
  const report = (id:string)=>sourcePath+id+'/runs/'+conflict!.run_id+'/conflicts';
  const resolve = (id:string)=>sourcePath+id+'/conflicts/'+conflict!.id;
  const body = {resolution:'link',candidateId:group!.id};
  await rejected(await f.request(f.admin,report(other!.id)),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,resolve(other!.id),'PUT',body),404,'NOT_FOUND');
  const token = async (scope:string)=>(await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Проверка доступа '+scope,scopes:[scope],
  }),201)).secret;
  const api = (secret:string,path:string,method='GET',data?:unknown)=>fetch(f.base+path,{
    method,headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:data===undefined?undefined:JSON.stringify(data),
  });
  const read = await token('read');
  await rejected(await api(read,report(source!.id)),403,'FORBIDDEN');
  await rejected(await api(read,resolve(source!.id),'PUT',body),403,'FORBIDDEN');
  const admin = await token('system:admin');
  const listed = await response<Page<DirectorySyncConflict>>(await api(admin,report(source!.id)),200);
  assert.deepEqual(listed.items[0]?.candidate,{id:group!.id,name:'Инфраструктура'});
  const resolved = await response<DirectorySyncConflict>(await api(admin,resolve(source!.id),'PUT',body),200);
  assert.equal(resolved.resolution,'link');

  const spec = await response<{paths:Record<string,Record<string,{'x-token-scopes':string[];requestBody?:unknown}>>}>(
    await fetch(f.base+'/openapi.json'),200);
  const get = spec.paths[sourcePath+'{sourceId}/runs/{runId}/conflicts']?.get;
  const put = spec.paths[sourcePath+'{sourceId}/conflicts/{conflictId}']?.put;
  assert.deepEqual(get?.['x-token-scopes'],['system:admin']);
  assert.deepEqual(put?.['x-token-scopes'],['system:admin']);
  assert.ok(put?.requestBody);
});

test('editing a source between sync pages releases its staging data and reports newly orphaned projects',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query("UPDATE project_members SET role='member' WHERE project_id=$1 AND role='admin'",[f.main.id]);
  await f.db.pool.query("DELETE FROM permission_assignments WHERE project_id=$1 AND role_id='admin'",[f.main.id]);
  const input = {name:'Каталог филиала',provider:'crowd',enabled:false,
    config:{url:'https://directory-fixture.example.test',application:'taskcup',nested:true}};
  const {rows:[run]} = await f.db.pool.query<{id:string;source_id:string}>(`
    WITH source AS (
      INSERT INTO directory_sync_sources(name,provider,config,enabled) VALUES($1,'crowd',$2,true) RETURNING id
    ) INSERT INTO directory_sync_runs(source_id,source_revision,status,phase,apply_cursor,lease,lease_until,affected_projects)
      SELECT id,1,'running','users',250,gen_random_uuid(),now()+interval '1 minute',ARRAY[$3::uuid] FROM source
      RETURNING id,source_id`,[input.name,input.config,f.main.id]);
  await f.db.pool.query(`INSERT INTO directory_sync_stage(run_id,kind,external_id,data)
    VALUES($1,'user','new-employee-412','{"email":"konstantin@example.test","active":true}')`,[run!.id]);

  await response(await f.request(f.admin,'/directory-sync/sources/'+run!.source_id,'PUT',input),200);
  const {rows:[state]} = await f.db.pool.query(`SELECT status,phase,apply_cursor,lease,lease_until FROM directory_sync_runs
    WHERE id=$1`,[run!.id]);
  assert.deepEqual(state,{status:'cancelled',phase:null,apply_cursor:'0',lease:null,lease_until:null});
  assert.equal((await f.db.pool.query('SELECT FROM directory_sync_stage WHERE run_id=$1',[run!.id])).rowCount,0);
  assert.equal((await f.db.pool.query(`SELECT FROM audit_entries WHERE project_id=$1 AND object_id=$2
    AND route='directory-sync/project-without-administrator'`,[f.main.id,run!.source_id])).rowCount,1);
  assert.equal((await f.db.pool.query(`SELECT FROM notifications
    WHERE user_id=$1 AND system_notice='directory-sync.project-without-administrator'`,[f.admin.id])).rowCount,1);
});
