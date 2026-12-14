import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { siteBackupEncryptedMagic } from '@taskcup/shared';
import { issueFixture, rejected, response, type IssueTestUser } from './issues-fixture';

const base = '/admin/site-export';
const confirmation = {confirmation:'RESTORE'};
const uploadChunkSize = 4 * 1024 * 1024;
type Upload = {id:string;received:number};

test('uploads site backup in bounded chunks with confirmation, retry and cancellation',async t=>{
  const directory = await mkdtemp(join(tmpdir(),'taskcup-restore-upload-'));
  const configured = process.env.SITE_RESTORE_UPLOAD_DIR;
  const byteLimit = process.env.SITE_RESTORE_UPLOAD_MAX_BYTES;
  process.env.SITE_RESTORE_UPLOAD_DIR = directory;
  process.env.SITE_RESTORE_UPLOAD_MAX_BYTES = String(8*1024*1024);
  t.after(async()=>{
    if (configured === undefined) delete process.env.SITE_RESTORE_UPLOAD_DIR;
    else process.env.SITE_RESTORE_UPLOAD_DIR = configured;
    if (byteLimit === undefined) delete process.env.SITE_RESTORE_UPLOAD_MAX_BYTES;
    else process.env.SITE_RESTORE_UPLOAD_MAX_BYTES = byteLimit;
    await rm(directory,{force:true,recursive:true});
  });
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const uploads = base+'/restores/uploads';
  const id = randomUUID();
  const chunkPath = uploads+'/'+id;
  const first = randomBytes(uploadChunkSize);
  first.set(Buffer.from(siteBackupEncryptedMagic));
  const last = randomBytes(179);
  const size = first.length+last.length;
  async function append(person:IssueTestUser,path:string,offset:number,bytes:Buffer) {
    const form = new FormData();
    form.append('file',new Blob([new Uint8Array(bytes)]),'архив.gz');
    return fetch(f.base+path+'?offset='+offset,{method:'PUT',body:form,
      headers:{cookie:person.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'}});
  }
  await rejected(await f.request(f.member,uploads,'POST',{id,size}),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,uploads,'POST',{id,size}),409,'SITE_RESTORE_MAINTENANCE');
  assert.deepEqual(await readdir(directory),[]);
  const {revision} = await response<{revision:string}>(await f.request(f.admin,base+'/maintenance'),200);
  await response(await f.request(f.admin,base+'/maintenance','PUT',{revision,enabled:true,message:''}),200);
  await rejected(await f.request(f.admin,uploads,'POST',{id:'мусор',size}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,uploads,'POST',{id,size:9*1024*1024}),413,'SITE_RESTORE_UPLOAD_TOO_LARGE');
  const started = await response<Upload>(await f.request(f.admin,uploads,'POST',{id,size}),201);
  assert.deepEqual(started,{id,received:0});
  await rejected(await f.request(f.admin,uploads,'POST',{id:randomUUID(),size}),409,'SITE_RESTORE_BUSY');
  await rejected(await append(f.admin,uploads+'/мусор',0,first),400,'INVALID_INPUT');
  await rejected(await append(f.admin,uploads+'/'+randomUUID(),0,first),404,'NOT_FOUND');
  const garbage = Buffer.alloc(first.length,0x71);
  await rejected(await append(f.admin,chunkPath,0,garbage),400,'SITE_RESTORE_INVALID_ARCHIVE');
  assert.deepEqual(await readdir(directory),[]);
  await rejected(await append(f.admin,chunkPath,uploadChunkSize,last),409,'SITE_RESTORE_UPLOAD_STALE');
  assert.deepEqual(await response<Upload>(await append(f.admin,chunkPath,0,first),200),{id,received:first.length});
  assert.deepEqual(await response<Upload>(await append(f.admin,chunkPath,0,first),200),{id,received:first.length});
  assert.deepEqual(await response<Upload>(await f.request(f.admin,uploads,'POST',{id,size}),201),{id,received:first.length});
  await rejected(await f.request(f.admin,chunkPath+'/finish','POST',confirmation),409,'SITE_RESTORE_UPLOAD_STALE');
  assert.deepEqual(await response<Upload>(await append(f.admin,chunkPath,first.length,last),200),{id,received:size});
  await response(await f.request(f.admin,chunkPath,'DELETE'),204);
  assert.deepEqual(await readdir(directory),[]);
  const retryId = randomUUID();
  const retryPath = uploads+'/'+retryId;
  const archive = Buffer.concat([first.subarray(0,37),last]);
  await response(await f.request(f.admin,uploads,'POST',{id:retryId,size:archive.length}),201);
  await response(await append(f.admin,retryPath,0,archive),200);
  await rejected(await f.request(f.admin,retryPath+'/finish','POST',{confirmation:'восстановить'}),400,'INVALID_INPUT');
  const queued = await response(await f.request(f.admin,retryPath+'/finish','POST',confirmation),202);
  assert.deepEqual(queued,{id:retryId,backupId:retryId,state:'queued',errorCode:null});
  assert.deepEqual(await response(await f.request(f.admin,retryPath+'/finish','POST',confirmation),202),queued);
  const [spool] = await readdir(directory);
  assert.ok(spool);
  assert.deepEqual(await readFile(join(directory,spool,'0.part')),archive);
  assert.equal((await f.db.pool.query('SELECT id FROM site_export_backups WHERE id=$1',[retryId])).rowCount,0);
});
