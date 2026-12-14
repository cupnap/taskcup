import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { siteRestoreUploadChunkBytes, type SiteRestore } from '@taskcup/shared';
import { tokenHash } from '../src/core';
import { siteOutbound } from '../src/core/outbound';
import { migrate } from '../src/migrate';
import { S3Object } from '../src/modules/issues';
import { AttachmentStorage } from '../src/modules/issues/attachment-storage';
import { loginProofSecret, SecretKeys, SecretStore } from '../src/modules/secrets';
import { activeAttachmentDirectory, generationDirectory } from '../src/modules/site-export/archive-storage';
import { seed } from '../src/seed';
import { backupName, captureSiteBackup, restoreSiteBackup, verifySiteBackup, type BackupContext } from '../tools/site-backup/archive';
import { controlDatabase, createScratch, databaseArtifactScope, databasePool, withDatabase } from '../tools/site-backup/archive-database';
import { workSiteBackups } from '../tools/site-backup/worker';

async function waitForFile(path:string) {
  const deadline = Date.now()+30000;
  for (;;) {
    if (await lstat(path).catch(()=>null)) return;
    if (Date.now()>deadline) throw Error('Timed out waiting for the PostgreSQL dump');
    await sleep(25);
  }
}

async function pauseFirstDump(root:string) {
  const {stdout} = await promisify(execFile)('which',['pg_dump']);
  const directory = await mkdtemp(join(root,'pause-dump-'));
  const ready = join(directory,'ready');
  const resume = join(directory,'resume');
  await writeFile(join(directory,'pg_dump'),`#!/bin/sh
${stdout.trim()} "$@" || exit $?
if [ ! -e '${ready}' ]; then
  touch '${ready}'
  for i in $(seq 1 1200); do
    if [ -e '${resume}' ]; then exit 0; fi
    sleep 0.025
  done
  exit 1
fi
`,{mode:0o700});
  return {path:directory+':'+process.env.PATH,wait:()=>waitForFile(ready),resume:()=>writeFile(resume,'')};
}

async function localPort() {
  const listener=createServer();
  listener.listen(0,'127.0.0.1');
  await once(listener,'listening');
  const address=listener.address();
  assert.ok(address && typeof address==='object');
  listener.close();
  await once(listener,'close');
  return address.port;
}

async function waitForMaintenance(port:number,expected:string,api:ChildProcess) {
  const deadline=Date.now()+30000;
  for (;;) {
    if (api.exitCode!==null || api.signalCode!==null) throw Error('Taskcup API stopped during restoration');
    const settings=await fetch(`http://127.0.0.1:${port}/api/site-maintenance`,{signal:AbortSignal.timeout(2500)})
      .then(res=>res.ok ? res.json() as Promise<{enabled:boolean;message:string}> : null).catch(()=>null);
    if (settings?.enabled && settings.message===expected) return;
    if (Date.now()>=deadline) throw Error('Taskcup did not open the expected database');
    await sleep(100);
  }
}

test('backup reconciles an attachment deleted after pg_dump copied its metadata', {timeout:90000}, async t => {
  const connection = process.env.DATABASE_URL!;
  assert.equal(new URL(connection).hostname,'test-db');
  const live = await createScratch(connection,'restore');
  const root = await mkdtemp(join(tmpdir(),'taskcup-backup-deletion-'));
  const context:BackupContext = {
    live:withDatabase(connection,live.name),verifier:process.env.SITE_BACKUP_VERIFY_DATABASE_URL!,
    attachmentRoot:join(root,'attachments'),workRoot:join(root,'.work'),keys:new SecretKeys(),
  };
  t.after(async()=>{ await live.dispose(); await rm(root,{recursive:true,force:true}); });
  await mkdir(context.attachmentRoot);
  await migrate(live.pool);
  await live.pool.query(`WITH author AS (
    INSERT INTO users(email,name) VALUES ('inventory@example.test','Кладовщик') RETURNING id
  ) INSERT INTO projects(key,name,lead_id) SELECT 'OPS','Операции склада',id FROM author`);
  const attachment = randomUUID();
  const name = 'Испытательная ведомость за ноябрь';
  await live.pool.query(`WITH submitted AS (
    INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
    SELECT p.id,1,t.id,s.id,r.id,'Сверка остатков',p.lead_id FROM projects p
    JOIN issue_types t ON t.project_id=p.id AND t.is_default JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
    CROSS JOIN issue_priorities r WHERE p.key='OPS' AND r.is_default RETURNING id,author_id
  ) INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview)
    SELECT $1,id,author_id,$2,'text/plain',19,false FROM submitted`,[attachment,name]);
  await writeFile(join(context.attachmentRoot,attachment),'inventory data here');
  const advisory = await pauseFirstDump(root);
  const previousPath = process.env.PATH;
  process.env.PATH = advisory.path;
  const path = join(root,'deleted.tar.gz');
  const result = captureSiteBackup(context,'native',path);
  void result.catch(()=>undefined);
  try {
    await advisory.wait();
    await live.pool.query('DELETE FROM issue_attachments WHERE id=$1',[attachment]);
    await rm(join(context.attachmentRoot,attachment));
  } finally {
    await advisory.resume();
    process.env.PATH = previousPath;
  }
  assert.ok(await result>0);
  assert.equal(await verifySiteBackup(context,path),'native');
});

test('backup worker reconciles scratch data and reports interruption after SIGKILL', {timeout:90000}, async t => {
  const connection = process.env.DATABASE_URL!;
  assert.equal(new URL(connection).hostname,'test-db');
  const live = await createScratch(connection,'restore');
  const root = await mkdtemp(join(tmpdir(),'taskcup-backup-crash-'));
  const directory = join(root,'backups');
  const context:BackupContext = {
    live:withDatabase(connection,live.name),verifier:process.env.SITE_BACKUP_VERIFY_DATABASE_URL!,
    attachmentRoot:join(root,'attachments'),workRoot:join(directory,'.work'),keys:new SecretKeys(),
  };
  const verifier = databasePool(controlDatabase(context.verifier));
  t.after(async()=>{ await verifier.end(); await live.dispose(); await rm(root,{recursive:true,force:true}); });
  await mkdir(context.attachmentRoot);
  await mkdir(directory);
  await migrate(live.pool);
  const ready = await pauseFirstDump(root);
  const scratch = async()=> (await verifier.query<{datname:string}>(
    "SELECT datname FROM pg_database WHERE datname LIKE 'taskcup_verify_%' ORDER BY datname",
  )).rows.map(({datname})=>datname);
  const before = await scratch();
  const {rows:[job]} = await live.pool.query<{id:string}>(
    "INSERT INTO site_export_backups(format,source) VALUES('native','manual') RETURNING id",
  );
  const worker = spawn(process.execPath,['--import','tsx',resolve(__dirname,'../tools/site-backup/archive-cli.ts'),'worker'],{
    stdio:'ignore',env:{...process.env,PATH:ready.path,DATABASE_URL:context.live,
      SITE_BACKUP_DIR:directory,ATTACHMENTS_DIR:context.attachmentRoot},
  });
  const closed = once(worker,'exit');
  try {
    await ready.wait();
    assert.ok((await scratch()).length>before.length);
    assert.equal((await readdir(context.workRoot)).length,1);
  } finally {
    worker.kill('SIGKILL');
    await ready.resume();
    await closed;
  }
  assert.equal(await workSiteBackups(context,directory),true);
  assert.deepEqual((await live.pool.query('SELECT state,error_code FROM site_export_backups WHERE id=$1',[job!.id])).rows,
    [{state:'failed',error_code:'BACKUP_INTERRUPTED'}]);
  assert.deepEqual(await scratch(),before);
  assert.deepEqual(await readdir(context.workRoot),[]);

  const {rows:[stoppedJob]}=await live.pool.query<{id:string}>(
    "INSERT INTO site_export_backups(format,source) VALUES('native','manual') RETURNING id",
  );
  const stop=await pauseFirstDump(root);
  const previousPath=process.env.PATH;
  process.env.PATH=stop.path;
  const stopSignal=new AbortController();
  const interrupted=workSiteBackups(context,directory,stopSignal.signal);
  void interrupted.catch(()=>undefined);
  try { await stop.wait(); }
  finally {
    stopSignal.abort();
    await stop.resume();
    process.env.PATH=previousPath;
  }
  assert.equal(await interrupted,true);
  assert.deepEqual((await live.pool.query('SELECT state,error_code FROM site_export_backups WHERE id=$1',[stoppedJob!.id])).rows,
    [{state:'failed',error_code:'BACKUP_INTERRUPTED'}]);

  const {rows:[restore]} = await live.pool.query<{id:string}>(`INSERT INTO site_export_restore_jobs
    (backup_id,actor_id,session_id,state) VALUES($1,$2,$3,'running') RETURNING id`,[randomUUID(),randomUUID(),randomUUID()]);
  const marker=join(context.workRoot,'online-cutover');
  await writeFile(marker,'');
  const control=databasePool(controlDatabase(connection));
  try {
    await control.query(`ALTER DATABASE "${live.name}" ALLOW_CONNECTIONS false`);
    const {rows:[disabled]}=await control.query<{datallowconn:boolean}>('SELECT datallowconn FROM pg_database WHERE datname=$1',[live.name]);
    assert.equal(disabled?.datallowconn,false);
    assert.equal(await workSiteBackups(context,directory),true);
    const {rows:[enabled]}=await control.query<{datallowconn:boolean}>('SELECT datallowconn FROM pg_database WHERE datname=$1',[live.name]);
    assert.equal(enabled?.datallowconn,true);
  } finally { await control.end(); }
  assert.deepEqual((await live.pool.query('SELECT state,error_code FROM site_export_restore_jobs WHERE id=$1',[restore!.id])).rows,
    [{state:'failed',error_code:'SITE_RESTORE_INTERRUPTED'}]);
  await assert.rejects(lstat(marker),{code:'ENOENT'});
});

test('restore worker refuses an expired session, reopens the API, and expires rollback data', {timeout:120000}, async t => {
  const connection = process.env.DATABASE_URL!;
  assert.equal(new URL(connection).hostname,'test-db');
  const live = await createScratch(connection,'restore');
  const root = await mkdtemp(join(tmpdir(),'taskcup-online-restore-'));
  const directory = join(root,'backups');
  const context:BackupContext = {
    live:withDatabase(connection,live.name),verifier:process.env.SITE_BACKUP_VERIFY_DATABASE_URL!,
    attachmentRoot:join(root,'attachments'),workRoot:join(directory,'.work'),keys:new SecretKeys(),
  };
  t.after(async()=>{ await live.dispose(); await rm(root,{recursive:true,force:true}); });
  await mkdir(context.attachmentRoot);
  await mkdir(directory);
  const initialGeneration = randomUUID();
  const initialPath = generationDirectory(context.attachmentRoot,initialGeneration);
  await mkdir(initialPath);
  const previousMarker = join(initialPath,'marker');
  await writeFile(previousMarker,'Файлы рабочей копии');
  await migrate(live.pool);
  await live.pool.query('INSERT INTO site_export_attachment_storage(generation) VALUES($1)',[initialGeneration]);
  const {rows:[actor]} = await live.pool.query<{id:string}>(
    "INSERT INTO users(email,name,sysadmin) VALUES ('operator@example.test','Оператор восстановления',true) RETURNING id",
  );
  const backupId = randomUUID();
  const size = await captureSiteBackup(context,'native',join(directory,backupName(backupId,'native')));
  await live.pool.query(`INSERT INTO site_export_backups(id,format,source,state,started_at,finished_at,verified_at,size_bytes,encrypted)
    VALUES($1,'native','manual','ready',now(),now(),now(),$2,true)`,[backupId,size]);
  await live.pool.query(`UPDATE site_export_maintenance SET enabled=true,message='Окно обслуживания' WHERE singleton;
    UPDATE users SET name='Сайт после создания копии'`);
  const queue = async (valid:boolean) => (await live.pool.query<{id:string}>(`WITH credential AS (
    INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$3,now()+$4*interval '1 hour') RETURNING id
  ) INSERT INTO site_export_restore_jobs(backup_id,actor_id,session_id) SELECT $2,$1,id FROM credential RETURNING id`,
  [actor!.id,backupId,randomUUID()+randomUUID(),valid?1:-1])).rows[0]!.id;
  const denied = await queue(false);
  assert.equal(await workSiteBackups(context,directory),true);
  assert.deepEqual((await live.pool.query('SELECT state,error_code FROM site_export_restore_jobs WHERE id=$1',[denied])).rows,
    [{state:'failed',error_code:'SITE_RESTORE_AUTH'}]);
  assert.deepEqual((await live.pool.query('SELECT name FROM users')).rows,[{name:'Сайт после создания копии'}]);

  const port=await localPort();
  const api=spawn(process.execPath,['--import','tsx',resolve(__dirname,'../src/main.ts')],{
    stdio:['ignore','pipe','pipe'],env:{...process.env,DATABASE_URL:context.live,ATTACHMENTS_DIR:context.attachmentRoot,PORT:String(port)},
  });
  let output='';
  const collect=(chunk:Buffer)=>{ output=(output+chunk.toString('utf8')).slice(-10000); };
  api.stdout.on('data',collect);
  api.stderr.on('data',collect);
  const stopped=once(api,'exit');
  t.after(async()=>{
    api.kill('SIGTERM');
    const forced=setTimeout(()=>api.kill('SIGKILL'),5000);
    try { await stopped; }
    finally { clearTimeout(forced); }
  });
  await waitForMaintenance(port,'Окно обслуживания',api);
  const accepted = await queue(true);
  assert.equal(await workSiteBackups(context,directory),true);
  const liveAfter = databasePool(context.live);
  const control = databasePool(controlDatabase(connection));
  const {rows:[rollback]} = await control.query<{name:string}>(`SELECT datname AS name FROM pg_database
    WHERE shobj_description(oid,'pg_database') LIKE $1`,['taskcup-backup-retired:%:'+initialGeneration]);
  t.after(async()=>{
    await liveAfter.end();
    try { if (rollback) await control.query('DROP DATABASE IF EXISTS "'+rollback.name+'" WITH (FORCE)'); }
    finally { await control.end(); }
  });
  assert.deepEqual((await liveAfter.query('SELECT state,error_code FROM site_export_restore_jobs WHERE id=$1',[accepted])).rows,
    [{state:'completed',error_code:null}]);
  try {
    await waitForMaintenance(port,'',api);
    assert.equal(api.exitCode,null);
  } catch (error) {
    t.diagnostic(output);
    throw error;
  }
  assert.deepEqual((await liveAfter.query('SELECT name FROM users')).rows,[{name:'Оператор восстановления'}]);
  assert.ok(rollback);
  assert.match(rollback.name,/^taskcup_previous_[a-f0-9]{32}$/);
  await assert.rejects(lstat(join(context.workRoot,'online-cutover')),{code:'ENOENT'});
  const currentPath = await activeAttachmentDirectory(liveAfter,context.attachmentRoot);
  assert.notEqual(currentPath,initialPath);
  const eightDaysAgo=Date.now()-8*86400000;
  const oldRootBlob=join(context.attachmentRoot,randomUUID()+'.sealed');
  await writeFile(oldRootBlob,'Данные до переноса вложений в отдельные поколения');
  await utimes(oldRootBlob,eightDaysAgo/1000,eightDaysAgo/1000);
  await utimes(initialPath,eightDaysAgo/1000,eightDaysAgo/1000);
  assert.equal(await workSiteBackups(context,directory),false);
  assert.equal(await readFile(previousMarker,'utf8'),'Файлы рабочей копии');
  await assert.rejects(lstat(oldRootBlob),{code:'ENOENT'});
  await control.query(`COMMENT ON DATABASE "${rollback.name}" IS 'taskcup-backup-retired:${eightDaysAgo}:${initialGeneration}'`);
  assert.equal(await workSiteBackups(context,directory),false);
  assert.equal((await control.query('SELECT 1 FROM pg_database WHERE datname=$1',[rollback.name])).rowCount,0);
  await assert.rejects(lstat(initialPath),{code:'ENOENT'});
  assert.equal((await lstat(currentPath)).isDirectory(),true);
});

test('admin uploads an encrypted backup from another instance and uses its key ring for cutover',{timeout:120000},async t=>{
  const connection = process.env.DATABASE_URL!;
  assert.equal(new URL(connection).hostname,'test-db');
  const source = await createScratch(connection,'restore');
  const live = await createScratch(connection,'restore');
  const root = await mkdtemp(join(tmpdir(),'taskcup-cross-instance-'));
  const directory = join(root,'backups');
  const uploads = join(root,'uploads');
  const originAttachments = join(root,'origin-files');
  const env = process.env.SITE_RESTORE_UPLOAD_DIR;
  process.env.SITE_RESTORE_UPLOAD_DIR = uploads;
  t.after(async()=>{
    if (env===undefined) delete process.env.SITE_RESTORE_UPLOAD_DIR;
    else process.env.SITE_RESTORE_UPLOAD_DIR=env;
    await live.dispose();
    await source.dispose();
    await rm(root,{force:true,recursive:true});
  });
  const originRing = 'origin-site:'+randomBytes(32).toString('base64');
  const originKeys = new SecretKeys('origin-site',originRing);
  const operatorKeys = new SecretKeys();
  const combinedRing = process.env.TASKCUP_SECRET_KEYS+','+originRing;
  const context:BackupContext = {live:withDatabase(connection,live.name),verifier:process.env.SITE_BACKUP_VERIFY_DATABASE_URL!,
    attachmentRoot:join(root,'attachments'),workRoot:join(directory,'.work'),keys:new SecretKeys(operatorKeys.active,combinedRing)};
  await mkdir(context.attachmentRoot);
  await mkdir(directory);
  await mkdir(originAttachments);
  await migrate(source.pool);
  await migrate(live.pool);
  const originProof = (await new SecretStore(operatorKeys).read(source.pool,loginProofSecret))!;
  await new SecretStore(originKeys).put(source.pool,loginProofSecret,originProof);
  const originName = 'Склад исходного экземпляра';
  await source.pool.query("INSERT INTO users(email,name,sysadmin) VALUES('origin-admin@example.test',$1,true)",[originName]);
  const sourceArchive = join(root,'source.tar.gz');
  await captureSiteBackup({...context,live:withDatabase(connection,source.name),attachmentRoot:originAttachments,keys:originKeys},
    'native',sourceArchive);
  const archive = await readFile(sourceArchive);
  const operatorName = 'Дежурный целевого экземпляра';
  const token = randomBytes(32).toString('hex');
  await live.pool.query(`WITH operator AS (
    INSERT INTO users(email,name,sysadmin) VALUES('target-admin@example.test',$1,true) RETURNING id
  ) INSERT INTO sessions(user_id,token_hash,expires_at) SELECT id,$2,now()+interval '1 hour' FROM operator`,
  [operatorName,tokenHash(token)]);
  await live.pool.query(`UPDATE site_export_maintenance SET enabled=true,message='Приём импортируемой копии' WHERE singleton`);
  const port = await localPort();
  const api = spawn(process.execPath,['--import','tsx',resolve(__dirname,'../src/main.ts')],{stdio:['ignore','pipe','pipe'],
    env:{...process.env,DATABASE_URL:context.live,ATTACHMENTS_DIR:context.attachmentRoot,PORT:String(port),
      TASKCUP_SECRET_KEYS:combinedRing,APP_ORIGIN:'http://taskcup.test'}});
  let output = '';
  const collect = (chunk:Buffer)=>{ output = (output+chunk.toString('utf8')).slice(-10000); };
  api.stdout.on('data',collect);
  api.stderr.on('data',collect);
  const stopped = once(api,'exit');
  t.after(async()=>{
    api.kill('SIGTERM');
    const forced = setTimeout(()=>api.kill('SIGKILL'),5000);
    try { await stopped; }
    finally { clearTimeout(forced); }
  });
  await waitForMaintenance(port,'Приём импортируемой копии',api);
  const uploadPath = `http://127.0.0.1:${port}/api/admin/site-export/restores/uploads`;
  const headers = {origin:'http://taskcup.test','x-taskcup-request':'1',cookie:'taskcup_session='+token};
  async function send(path:string,body:unknown,status:number) {
    const result = await fetch(uploadPath+path,{method:'POST',headers:{...headers,'content-type':'application/json'},
      body:JSON.stringify(body)});
    const text = await result.text();
    assert.equal(result.status,status,text);
    return JSON.parse(text) as unknown;
  }
  async function upload() {
    const id = randomUUID();
    await send('',{id,size:archive.length},201);
    for (let offset=0;offset<archive.length;offset+=siteRestoreUploadChunkBytes) {
      const body = new FormData();
      body.append('file',new Blob([new Uint8Array(archive.subarray(offset,offset+siteRestoreUploadChunkBytes))]),'архив.part');
      const result = await fetch(uploadPath+'/'+id+'?offset='+offset,{method:'PUT',headers,body});
      assert.equal(result.status,200,await result.text());
    }
    return id;
  }
  const ignored = await upload();
  assert.equal(await workSiteBackups(context,directory),false);
  await live.pool.query("UPDATE site_export_restore_jobs SET upload_expires_at=now()-interval '1 second' WHERE id=$1",[ignored]);
  assert.equal(await workSiteBackups(context,directory),false);
  assert.equal((await live.pool.query('SELECT error_code FROM site_export_restore_jobs WHERE id=$1',[ignored])).rows[0]?.error_code,
    'SITE_RESTORE_INTERRUPTED');
  assert.deepEqual(await readdir(uploads),[]);
  const rejected = await upload();
  await send('/'+rejected+'/finish',{confirmation:'RESTORE'},202);
  assert.equal(await workSiteBackups({...context,keys:operatorKeys},directory),true);
  assert.equal((await live.pool.query('SELECT error_code FROM site_export_restore_jobs WHERE id=$1',[rejected])).rows[0]?.error_code,
    'SITE_RESTORE_FAILED');
  assert.deepEqual((await live.pool.query('SELECT name FROM users')).rows,[{name:operatorName}]);
  assert.deepEqual(await readdir(uploads),[]);
  const accepted = await upload();
  const queued = await send('/'+accepted+'/finish',{confirmation:'RESTORE'},202) as SiteRestore;
  assert.deepEqual(queued,{id:accepted,backupId:accepted,state:'queued',errorCode:null});
  assert.equal(await workSiteBackups(context,directory),true);
  const restored = databasePool(context.live);
  const control = databasePool(controlDatabase(connection));
  const {rows:[rollback]} = await control.query<{name:string}>(`SELECT datname AS name FROM pg_database
    WHERE shobj_description(oid,'pg_database') LIKE 'taskcup-backup-retired:%' AND datname LIKE $1`,
  ['taskcup_previous_'+databaseArtifactScope(context.live)+'%']);
  t.after(async()=>{
    await restored.end();
    try { if (rollback) await control.query('DROP DATABASE "'+rollback.name+'" WITH (FORCE)'); }
    finally { await control.end(); }
  });
  assert.ok(rollback);
  assert.deepEqual((await restored.query('SELECT name FROM users')).rows,[{name:originName}]);
  assert.deepEqual((await restored.query('SELECT id,state FROM site_export_restore_jobs')).rows,[{id:accepted,state:'completed'}]);
  assert.equal(await new SecretStore(context.keys).read(restored,loginProofSecret),originProof);
  assert.deepEqual(await readdir(uploads),[]);
  try { await waitForMaintenance(port,'',api); }
  catch (error) { t.diagnostic(output); throw error; }
});

test('PostgreSQL and local, legacy and S3 attachments restore atomically; failed backup and interrupted publication recover',async t=>{
  const connection=process.env.DATABASE_URL!;
  assert.equal(new URL(connection).hostname,'test-db');
  const verifier=process.env.SITE_BACKUP_VERIFY_DATABASE_URL!;
  const endpoint=process.env.ATTACHMENT_S3_FIXTURE!;
  assert.equal(new URL(endpoint).hostname,'attachment-s3');
  const mode=async(state:'online'|'offline')=>assert.ok((await fetch(endpoint+'/test/'+state)).ok);
  await mode('online');
  const root=await mkdtemp(join(tmpdir(),'taskcup-native-'));
  const live=await createScratch(connection,'restore');
  const destination=await createScratch(connection,'restore');
  const keys=new SecretKeys();
  const workRoot=join(root,'work');
  const liveUrl=withDatabase(connection,live.name);
  const restoreUrl=withDatabase(connection,destination.name);
  const context:BackupContext={live:liveUrl,verifier,attachmentRoot:join(root,'files'),workRoot,keys};
  const restoredContext={...context,live:restoreUrl,attachmentRoot:join(root,'restore')};
  t.after(async()=>{
    await mode('online');
    await destination.dispose();
    await live.dispose();
    await rm(root,{recursive:true,force:true});
  });
  await mkdir(context.attachmentRoot);
  await mkdir(restoredContext.attachmentRoot);
  const backupDir=join(root,'catalogue');
  await mkdir(backupDir);
  const {pool}=live;
  await migrate(pool,'3650');
  process.env.DEMO_ADMIN_PASSWORD='Локальная проверка архива #771';
  process.env.DEMO_USER_PASSWORD='Локальная проверка архива #772';
  await seed(pool);
  const title='Резервная копия партии инструментов. Склад №41';
  const {rows:[issue]}=await pool.query<{id:string;author_id:string}>(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
    SELECT p.id,1,t.id,s.id,r.id,$1,p.lead_id FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
    JOIN issue_statuses s ON s.project_id=p.id AND s.is_default CROSS JOIN issue_priorities r
    WHERE p.key='OPS' AND r.is_default RETURNING id,author_id`,[title]);
  const bytes=Buffer.from('Содержимое ведомости\n'+('Международная перевозка\0\u0001'.repeat(37000)));
  const legacy=Buffer.alloc(0);
  const credentials={accessKeyId:'local-taskcup-key',secretAccessKey:'local-taskcup-secret-for-s3-fixture'};
  const store={id:randomUUID(),endpoint,region:'us-east-1',bucket:'taskcup-attachments',prefix:'backup-тест/'+randomUUID()};
  const remoteId=randomUUID();
  const localId=randomUUID();
  const legacyId=randomUUID();
  const ids=[remoteId,localId,legacyId];
  for(const id of ids) await pool.query(
    `INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview,sealed,key_id)
     VALUES($1,$2,$3,$4,'application/octet-stream',$5,false,$6,$7)`,
    [id,issue!.id,issue!.author_id,'Ведомость-'+id.slice(0,8),id===legacyId?0:bytes.length,id!==legacyId,id!==legacyId?keys.active:null],
  );
  process.env.ATTACHMENTS_DIR=context.attachmentRoot;
  const storage=new AttachmentStorage(keys);
  await storage.putBytes(localId,bytes);
  await storage.putBytes(remoteId,bytes);
  await writeFile(join(context.attachmentRoot,legacyId),legacy);
  await pool.query('INSERT INTO issue_attachment_s3_stores(id,endpoint,region,bucket,prefix) VALUES($1,$2,$3,$4,$5)',
    [store.id,store.endpoint,store.region,store.bucket,store.prefix]);
  await pool.query('UPDATE issue_attachment_settings SET s3_store_id=$1 WHERE singleton',[store.id]);
  await new SecretStore(keys).put(pool,{namespace:'issue-attachment-s3',reference:store.id},JSON.stringify(credentials));
  const objectFile=storage.sealedPath(remoteId);
  const objectSize=(await lstat(objectFile)).size;
  const remote=new S3Object(siteOutbound(pool),store,credentials,remoteId);
  assert.equal(await remote.put(objectFile,objectSize,20000,AbortSignal.timeout(20000)),true);
  await pool.query(`INSERT INTO issue_attachment_s3_objects(attachment_id,store_id,state,byte_count)
    VALUES($1,$2,'ready',$3)`,[remoteId,store.id,objectSize]);
  await rm(objectFile);
  await migrate(pool);
  await pool.query(`INSERT INTO devops_workflow_rules(project_id,owner_id,version,rules)
    SELECT project_id,author_id,1,'[]'::jsonb FROM issues WHERE id=$1`,[issue!.id]);
  const {rowCount:receipts}=await pool.query(`WITH event AS (
      INSERT INTO outbox_events(type,payload) SELECT 'issue.updated',
       jsonb_build_object('issueId',id,'projectId',project_id,'actorId',author_id,'fields',ARRAY['title']) FROM issues WHERE id=$1
      RETURNING id
    ) INSERT INTO devops_workflow_receipts(event_id,issue_id) SELECT id,$1 FROM event`,[issue!.id]);
  assert.equal(receipts,1);
  const original={
    people:(await pool.query('SELECT id,email,name FROM users ORDER BY id')).rows,
    projects:(await pool.query('SELECT id,key,name FROM projects ORDER BY id')).rows,
    issues:(await pool.query('SELECT id,title FROM issues ORDER BY id')).rows,
    devops:(await pool.query('SELECT project_id,owner_id,version,rules FROM devops_workflow_rules')).rows,
  };
  assert.deepEqual([original.people.length,original.projects.length,original.issues.length,original.devops.length],[4,2,1,1]);
  const native=join(root,'manual.tar.gz');
  assert.ok(await captureSiteBackup(context,'native',native)>0);
  await mode('offline');
  assert.equal(await verifySiteBackup(context,native),'native');
  await pool.query("UPDATE site_export_schedule SET enabled=true,format='xml',next_run_at=now()-interval '1 minute' WHERE singleton");
  assert.equal(await workSiteBackups(context,backupDir),true);
  assert.deepEqual((await pool.query('SELECT state,error_code FROM site_export_backups ORDER BY created_at,id')).rows,[
    {state:'failed',error_code:'BACKUP_FAILED'},
  ]);
  assert.deepEqual(await readdir(backupDir),[]);
  await mode('online');
  await pool.query("UPDATE site_export_schedule SET next_run_at=now()-interval '1 minute' WHERE singleton");
  const attempt=await Promise.all([workSiteBackups(context,backupDir),workSiteBackups(context,backupDir)]);
  assert.equal(attempt.filter(Boolean).length,1);
  const {rows:[created]}=await pool.query<{id:string;size_bytes:string;verified_at:Date}>(
    "SELECT id,size_bytes,verified_at FROM site_export_backups WHERE state='ready' AND source='scheduled' AND format='xml'",
  );
  assert.ok(created?.verified_at);
  const xml=join(backupDir,backupName(created.id,'xml'));
  assert.equal(Number(created.size_bytes),(await lstat(xml)).size);
  // Restart after the artifact was linked and before recording the completed job.
  await pool.query(`UPDATE site_export_backups SET state='running',finished_at=NULL,verified_at=NULL,size_bytes=NULL WHERE id=$1`,[created.id]);
  await mode('offline');
  assert.equal(await workSiteBackups(context,backupDir),true);
  assert.deepEqual((await pool.query('SELECT state FROM site_export_backups WHERE id=$1',[created.id])).rows,[{state:'ready'}]);

  await migrate(destination.pool);
  const sentinel=join(restoredContext.attachmentRoot,'previous-state');
  await writeFile(sentinel,'existing working copy');
  const bad=join(root,'damaged.tar.gz');
  const damaged=await readFile(native);
  damaged[120]=damaged[120]!^0xfa;
  await writeFile(bad,damaged);
  await assert.rejects(restoreSiteBackup(restoredContext,bad,false));
  assert.deepEqual((await destination.pool.query('SELECT id FROM users')).rows,[]);
  assert.equal(await readFile(sentinel,'utf8'),'existing working copy');
  await assert.rejects(restoreSiteBackup(restoredContext,xml,false),/Close remaining database connections and check rename permissions/);
  assert.deepEqual((await destination.pool.query('SELECT id FROM users')).rows,[]);
  await destination.close();
  const rollback=await restoreSiteBackup(restoredContext,xml,false);
  assert.match(rollback,/^taskcup_previous_[a-f0-9]{32}$/);
  const control=databasePool(controlDatabase(connection));
  t.after(async()=>{
    try { await control.query('DROP DATABASE '+rollback+' WITH (FORCE)'); }
    finally { await control.end(); }
  });
  const restored=databasePool(restoreUrl);
  try {
    assert.deepEqual({
      people:(await restored.query('SELECT id,email,name FROM users ORDER BY id')).rows,
      projects:(await restored.query('SELECT id,key,name FROM projects ORDER BY id')).rows,
      issues:(await restored.query('SELECT id,title FROM issues ORDER BY id')).rows,
      devops:(await restored.query('SELECT project_id,owner_id,version,rules FROM devops_workflow_rules')).rows,
    },original);
    assert.deepEqual((await restored.query('SELECT enabled FROM site_export_maintenance')).rows,[{enabled:true}]);
    assert.deepEqual((await restored.query('SELECT enabled FROM site_export_schedule')).rows,[{enabled:false}]);
    assert.deepEqual((await restored.query('SELECT id FROM site_export_backups')).rows,[]);
    assert.deepEqual((await restored.query('SELECT attachment_id FROM issue_attachment_s3_objects')).rows,[]);
    assert.deepEqual((await restored.query('SELECT type FROM outbox_events')).rows,[{type:'site-export.site.restored'}]);
    assert.deepEqual((await restored.query('SELECT event_id FROM devops_workflow_receipts')).rows,[]);
    assert.equal(await readFile(sentinel,'utf8'),'existing working copy');
    process.env.ATTACHMENTS_DIR=await activeAttachmentDirectory(restored,restoredContext.attachmentRoot);
    const restoredStorage=new AttachmentStorage(keys);
    for(const id of ids) {
      const chunks:Buffer[]=[];
      for await(const chunk of await restoredStorage.read(id)) chunks.push(chunk as Buffer);
      assert.deepEqual(Buffer.concat(chunks),id===legacyId?legacy:bytes);
    }
  } finally {
    await restored.end();
  }
  await assert.rejects(restoreSiteBackup(context,native,true),/empty Taskcup database or an existing sandbox/);
  const sandbox=await createScratch(connection,'sandbox');
  t.after(()=>sandbox.dispose());
  await sandbox.close();
  process.env.SANDBOX_ADMIN_EMAIL='sandbox-admin@example.test';
  process.env.SANDBOX_ADMIN_PASSWORD='Изолированная копия песочницы 1947!';
  const sandboxContext={...context,live:withDatabase(connection,sandbox.name),attachmentRoot:join(root,'sandbox-files')};
  await mkdir(sandboxContext.attachmentRoot);
  const sandboxPrevious=await restoreSiteBackup(sandboxContext,native,true);
  assert.match(sandboxPrevious,/^taskcup_previous_[a-f0-9]{32}$/);
  t.after(async()=>{
    const cleanup=databasePool(controlDatabase(connection));
    try { await cleanup.query('DROP DATABASE '+sandboxPrevious+' WITH (FORCE)'); }
    finally { await cleanup.end(); }
  });
  const isolated=databasePool(sandboxContext.live);
  try {
    assert.deepEqual((await isolated.query('SELECT email FROM users')).rows,[{email:process.env.SANDBOX_ADMIN_EMAIL}]);
    assert.equal((await isolated.query('SELECT 1 FROM site_export_sandbox')).rowCount,1);
    assert.deepEqual(await readdir(await activeAttachmentDirectory(isolated,sandboxContext.attachmentRoot)),[]);
    assert.deepEqual((await isolated.query('SELECT namespace,reference FROM integration_secrets')).rows,
      [{namespace:'account-login-proof',reference:'instance'}]);
    assert.deepEqual((await isolated.query('SELECT title FROM issues WHERE title=$1',[title])).rows,[]);
  } finally {
    await isolated.end();
  }
  await pool.query("UPDATE site_export_backups SET finished_at=now()-interval '40 days'");
  assert.equal(await workSiteBackups(context,backupDir),false);
  assert.deepEqual(await readdir(backupDir),[]);
  assert.deepEqual((await pool.query('SELECT id FROM site_export_backups')).rows,[]);
});
