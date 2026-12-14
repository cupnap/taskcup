import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { issueFixture, response } from './issues-fixture';

test('site restore requires maintenance, explicit confirmation and a live administrator session', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const base = '/admin/site-export';
  const {rows:[backup]} = await f.db.pool.query<{id:string}>(`INSERT INTO site_export_backups
    (format,source,state,started_at,finished_at,verified_at,size_bytes) VALUES
    ('native','manual','ready',now(),now(),now(),358491) RETURNING id`);
  const path = base+'/backups/'+backup!.id+'/restore';
  const confirmation = {confirmation:'RESTORE'};
  await response(await f.request(f.member,path,'POST',confirmation),403);
  await response(await f.request(f.admin,path,'POST',{confirmation:'восстановить'}),400);
  await response(await f.request(f.admin,base+'/backups/мусор/restore','POST',confirmation),400);
  const disabled = await response<{error:{code:string}}>(await f.request(f.admin,path,'POST',confirmation),409);
  assert.equal(disabled.error.code,'SITE_RESTORE_MAINTENANCE');

  const {revision} = await response<{revision:string}>(await f.request(f.admin,base+'/maintenance'),200);
  const enabled = await response<{revision:string}>(await f.request(f.admin,base+'/maintenance','PUT',{
    revision,enabled:true,message:'Восстанавливаем копию после обслуживания',
  }),200);
  await response(await f.request(f.admin,base+'/backups/'+randomUUID()+'/restore','POST',confirmation),404);
  const job = await response<{id:string;backupId:string;state:string;errorCode:string|null}>(
    await f.request(f.admin,path,'POST',confirmation),202);
  assert.deepEqual(job,{id:job.id,backupId:backup!.id,state:'queued',errorCode:null});
  assert.deepEqual(await response(await f.request(f.admin,base+'/restores/'+job.id),200),job);
  const busy = await response<{error:{code:string}}>(await f.request(f.admin,path,'POST',confirmation),409);
  assert.equal(busy.error.code,'SITE_RESTORE_BUSY');
  await response(await f.request(f.admin,base+'/restores/'+randomUUID()),404);
  const maintenanceLocked = await response<{error:{code:string}}>(await f.request(f.admin,base+'/maintenance','PUT',{
    revision:enabled.revision,enabled:false,message:'',
  }),409);
  assert.equal(maintenanceLocked.error.code,'SITE_RESTORE_BUSY');
  const {rows} = await f.db.pool.query('SELECT actor_id AS actor,object_id AS object FROM audit_entries WHERE object_id=$1',[job.id]);
  assert.deepEqual(rows,[{actor:f.admin.id,object:job.id}]);
});
