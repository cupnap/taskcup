import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { siteBackupEncryptedMagic } from '@taskcup/shared';
import { io } from 'socket.io-client';
import { createApp } from '../src/bootstrap';
import {createTestServer, webSetupPayload} from './harness';
import { issueFixture, response } from './issues-fixture';

const base = '/admin/site-export';

test('site backup requests are paginated, scoped, validated and audited', async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.admin, '/profile', 'PATCH', {language:'en'}),200);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await response(await f.request(f.member, base+'/backups'), 403);
  await response(await f.request(f.admin, base+'/backups', 'POST', {format:'zip'}), 400);
  await response(await f.request(f.admin, base+'/backups/не-uuid'), 400);
  const missing = await response(await f.request(f.admin, base+'/backups/'+randomUUID()), 404);
  assert.deepEqual(missing, {error:{code:'NOT_FOUND', message:'Resource not found'}});
  const create = (format:string) => f.request(f.admin,base+'/backups','POST',{format})
    .then(r => response<{id:string;format:string;state:string;sizeBytes:number|null}>(r,202));
  const native = await create('native');
  const xml = await create('xml');
  assert.equal(native.state, 'queued');
  assert.equal(xml.format, 'xml');
  assert.equal(xml.sizeBytes, null);
  const read = (query:string) => f.request(f.admin,base+'/backups'+query)
    .then(r => response<{nextCursor:string;items:typeof native[]}>(r,200));
  const first = await read('?limit=1');
  assert.deepEqual(first.items,[xml]);
  assert.deepEqual((await read('?limit=1&cursor='+first.nextCursor)).items,[native]);
  const unavailable = await response(await f.request(f.admin,base+'/backups/'+native.id+'/archive'),404);
  assert.deepEqual(unavailable,missing);
  const token = await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Инвентаризация',scopes:['read'],
  }),201);
  await response(await fetch(f.base+base+'/backups',{headers:{authorization:'Bearer '+token.secret}}),403);
  const operator = await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Планировщик бэкапов',scopes:['system:admin'],
  }),201);
  const permitted = await response<{id:string;state:string}>(await fetch(f.base+base+'/backups',{
    method:'POST',headers:{authorization:'Bearer '+operator.secret,'content-type':'application/json'},
    body:JSON.stringify({format:'native'}),
  }),202);
  assert.equal(permitted.state,'queued');
  const audits = (await f.db.pool.query('SELECT object_id FROM audit_entries WHERE action=$1 ORDER BY at',
    ['site-export.manage'])).rows;
  assert.deepEqual(audits.map(row=>row.object_id),[native.id,xml.id,permitted.id]);
});

test('backup schedule rejects stale concurrent writes and starts its first interval on activation', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const path = base+'/schedule';
  const initial = await response<{revision:string;enabled:boolean;nextRunAt:string|null}>(await f.request(f.admin,path),200);
  assert.equal(initial.enabled,false);
  assert.equal(initial.nextRunAt,null);
  const settings = {revision:initial.revision,enabled:true,format:'xml',intervalHours:8,retentionDays:14};
  await response(await f.request(f.member,path,'PUT',settings),403);
  await response(await f.request(f.admin,path,'PUT',{...settings,retentionDays:0}),400);
  const saved = await response<{revision:string;nextRunAt:string}>(await f.request(f.admin,path,'PUT',settings),200);
  assert.notEqual(saved.revision,initial.revision);
  assert.ok(Date.parse(saved.nextRunAt) >= Date.now()+8*3600000-2000);
  await response(await f.request(f.admin,path,'PUT',{...settings,enabled:false}),409);
  const stopped = await response<{nextRunAt:string|null}>(
    await f.request(f.admin,path,'PUT',{...settings,revision:saved.revision,enabled:false}),200);
  assert.equal(stopped.nextRunAt,null);
});

test('only verified, encrypted and regular backup files can be downloaded and reads are audited', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const dir = await mkdtemp(join(tmpdir(),'taskcup-site-backup-'));
  const original = process.env.SITE_BACKUP_DIR;
  process.env.SITE_BACKUP_DIR = dir;
  t.after(async () => {
    if (original === undefined) delete process.env.SITE_BACKUP_DIR;
    else process.env.SITE_BACKUP_DIR = original;
    await rm(dir,{recursive:true,force:true});
  });
  const {id} = await response<{id:string}>(await f.request(f.admin,base+'/backups','POST',{format:'xml'}),202);
  const file = join(dir,id+'.xml.gz');
  const legacy = gzipSync('<taskcup-backup>Пробное восстановление</taskcup-backup>');
  await writeFile(file,legacy);
  const path = base+'/backups/'+id+'/archive';
  await response(await f.request(f.admin,path),404);
  await f.db.pool.query(`UPDATE site_export_backups SET state='ready',started_at=now(),finished_at=now(),
    verified_at=now(),size_bytes=$2 WHERE id=$1`,[id,legacy.length]);
  await response(await f.request(f.admin,path),404);
  const bytes = Buffer.concat([Buffer.from(siteBackupEncryptedMagic),Buffer.alloc(128,21)]);
  await writeFile(file,bytes);
  await f.db.pool.query('UPDATE site_export_backups SET encrypted=true,size_bytes=$2 WHERE id=$1',[id,bytes.length]);
  await response(await f.request(f.member,path),403);
  const download = await f.request(f.admin,path);
  assert.equal(download.status,200);
  assert.equal(download.headers.get('Cache-Control'),'no-store');
  assert.equal(download.headers.get('Content-Type'),'application/octet-stream');
  assert.equal(download.headers.get('Content-Disposition'),'attachment; filename="taskcup-'+id+'.xml.gz"');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()),bytes);
  const audit = (await f.db.pool.query("SELECT actor_id,object_id FROM audit_entries WHERE action='site-export.download'")).rows;
  assert.deepEqual(audit,[{actor_id:f.admin.id,object_id:id}]);
  const wrongPath = join(dir,'wrong');
  await writeFile(wrongPath,bytes);
  await rm(file);
  await symlink(wrongPath,file);
  await response(await f.request(f.admin,path),404);
  assert.equal((await f.db.pool.query("SELECT 1 FROM audit_entries WHERE action='site-export.download'")).rowCount,1);
});

test('maintenance blocks ordinary users and inbound hooks while administrators can recover', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const path = base+'/maintenance';
  const initial = await response<{revision:string;enabled:boolean}>(await f.request(f.admin,path),200);
  const message = 'Обновляем хранилище вложений. Повторите попытку позже.';
  const update = {revision:initial.revision,enabled:true,message};
  await response(await f.request(f.member,path,'PUT',update),403);
  await response(await f.request(f.admin,path,'PUT',{...update,message:'\0'}),400);
  await response(await f.request(f.admin,path,'PUT',{...update,message:'\ud800'}),400);
  const active = await response<{revision:string}>(await f.request(f.admin,path,'PUT',update),200);
  assert.deepEqual(await response(await fetch(f.base+'/site-maintenance'),200),{enabled:true,message});
  const {language} = await response<{language:string}>(await fetch(f.base+'/site/settings'),200);
  assert.equal(language,'ru');
  await response(await fetch(f.base+'/policies/admission'),204);
  for (const res of [await f.request(f.member,'/projects'), await fetch(f.base+'/vcs/hooks/gitlab',{method:'POST'})]) {
    const body = await response<{error:{code:string}}>(res,503);
    assert.equal(body.error.code,'SITE_MAINTENANCE');
    assert.ok(res.headers.has('Retry-After'));
  }
  await response(await f.request(f.admin,'/projects'),200);
  await response(await f.request(f.admin,path,'PUT',{...update,enabled:false}),409);
  await response(await f.request(f.admin,path,'PUT',{...update,revision:active.revision,enabled:false}),200);
  assert.deepEqual(await response(await fetch(f.base+'/site-maintenance'),200),{enabled:false,message:''});
  await response(await f.request(f.member,'/projects'),200);
});

test('maintenance admission reuses its state across requests and invalidates after a committed change', async t => {
  const f = await issueFixture(t);
  const pool = f.db.pool;
  const query = pool.query;
  const observe = function (this:typeof pool,...args:unknown[]) {
    return Reflect.apply(query,this,args) as unknown;
  } as typeof pool.query;
  const admissionReads = t.mock.method(pool,'query',observe);
  const replica = await createApp();
  try {
    await replica.listen(0,'127.0.0.1');
    const origin = await replica.getUrl();
    const primaryRequest = () => f.request(f.member,'/projects');
    const replicaRequest = () => fetch(origin+'/api/projects',{headers:{cookie:f.member.cookie}});
    for (let attempt=0;attempt<8;attempt++) await response(await primaryRequest(),200);
    assert.equal(admissionReads.mock.calls.filter(call=>
      String(call.arguments[0]).includes('SELECT enabled FROM site_export_maintenance')).length,0);
    await pool.query('UPDATE site_export_maintenance SET enabled=true WHERE singleton');
    await response(await primaryRequest(),503);
    await response(await replicaRequest(),503);
    await pool.query('UPDATE site_export_maintenance SET enabled=false WHERE singleton');
    await response(await primaryRequest(),200);
    await response(await replicaRequest(),200);
  } finally {
    await replica.close();
  }
});

test('maintenance closes active realtime subscribers and rejects reconnects before mode is cleared', {timeout:30000}, async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const socket = io(new URL(f.base).origin,{autoConnect:false,reconnection:false,transports:['websocket'],
    extraHeaders:{origin:'http://taskcup.test',cookie:f.member.cookie}});
  t.after(()=>{ socket.close(); });
  const connect = () => new Promise<void>((resolve,reject) => {
    socket.once('connect',() => { socket.off('connect_error',reject); resolve(); });
    socket.once('connect_error',reject);
    socket.connect();
  });
  await connect();
  assert.deepEqual(await socket.timeout(5000).emitWithAck('project.subscribe',{projectId:f.main.id}),{ok:true});
  const path = base+'/maintenance';
  const initial = await response<{revision:string}>(await f.request(f.admin,path),200);
  const disconnected = new Promise(resolve=>socket.once('disconnect',resolve));
  const enabled = await response<{revision:string}>(await f.request(f.admin,path,'PUT',{
    revision:initial.revision,enabled:true,message:'',
  }),200);
  await disconnected;
  const refused = new Promise<Error>(resolve=>socket.once('connect_error',resolve));
  socket.connect();
  assert.equal((await refused).message,'UNAUTHENTICATED');
  await response(await f.request(f.admin,path,'PUT',{revision:enabled.revision,enabled:false,message:''}),200);
  await connect();
});

test('restoring an unconfigured site in maintenance permits exactly one initial administrator', async t => {
  const f = await createTestServer();
  t.after(()=>f.close());
  await f.db.pool.query('UPDATE site_export_maintenance SET enabled=true WHERE singleton');
  const setup = () => fetch(f.base+'/auth/setup',{
    method:'POST',headers:{origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'},
    body:JSON.stringify(webSetupPayload({email:'operator@example.test',name:'Инженер восстановления',password:'restore keeper telescope 8327'})),
  });
  await response(await setup(),201);
  await response(await setup(),409);
});
