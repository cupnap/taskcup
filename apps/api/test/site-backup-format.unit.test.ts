import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { pack } from 'tar-stream';
import { SecretKeys } from '../src/modules/secrets';
import { packBackup, unpackBackup } from '../tools/site-backup/archive-format';

const keys = new SecretKeys('transport', 'transport:'+Buffer.alloc(32,0x11).toString('base64'));
const otherKeys = new SecretKeys('transport', 'transport:'+Buffer.alloc(32,0x42).toString('base64'));
const attachment = 'attachments/6accc562-d289-44a6-8b50-2e33ac652dc6.sealed';

for (const format of ['native','xml'] as const) test(format+' backup preserves binary data, rejects tampering and requires separate keys',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'taskcup-archive-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const source=join(dir,'source');
  const output=join(dir,'copy');
  const backup=join(dir,format);
  const dump=Buffer.from('PGDMP\0Журнал склада после снежной бури\n');
  const payload=Buffer.concat([randomBytes(2200000),Buffer.from('фотография при приёмке; #41')]);
  await mkdir(join(source,'attachments'),{recursive:true});
  await writeFile(join(source,'database.dump'),dump);
  await writeFile(join(source,attachment),payload);
  await packBackup(format,source,['database.dump',attachment],backup,keys);
  const bytes=await readFile(backup);
  assert.ok(bytes.length>0);
  assert.equal(await unpackBackup(backup,output,keys),format);
  assert.deepEqual(await readFile(join(output,'database.dump')),dump);
  assert.deepEqual(await readFile(join(output,attachment)),payload);
  await assert.rejects(unpackBackup(backup,join(dir,'wrong-key'),otherKeys),/authentication/i);
  bytes[bytes.length-1]=bytes[bytes.length-1]!^1;
  const corrupted=join(dir,'broken');
  await writeFile(corrupted,bytes);
  await assert.rejects(unpackBackup(corrupted,join(dir,'invalid'),keys),/authentication|invalid/i);
});

test('backup authenticates its header before creating an extraction directory',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'taskcup-header-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const backup=join(dir,'backup');
  const destination=join(dir,'staging');
  await writeFile(join(dir,'database.dump'),'PGDMP\0Хэши паролей и пользовательские данные');
  await packBackup('native',dir,['database.dump'],backup,keys);
  await assert.rejects(unpackBackup(backup,destination,otherKeys),/authentication/i);
  await assert.rejects(stat(destination),{code:'ENOENT'});
});

test('a downloaded backup protects the dump even when its outer archive is decoded',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'taskcup-private-backup-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const backup=join(dir,'backup');
  const privateData=Buffer.from('PGDMP\0viktoria@example.test\0$argon2id$локальные хэши паролей');
  await writeFile(join(dir,'database.dump'),privateData);
  await packBackup('native',dir,['database.dump'],backup,keys);
  const archive=await readFile(backup);
  const decoded=archive[0]===0x1f && archive[1]===0x8b ? gunzipSync(archive) : archive;
  assert.equal(decoded.includes(privateData),false,'a recipient without the key cannot recover private data');
  await unpackBackup(backup,join(dir,'staging'),keys);
  assert.deepEqual(await readFile(join(dir,'staging','database.dump')),privateData);
});

test('a backup above the configured inflation ratio is rejected before creating files',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'taskcup-backup-limits-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const backup=join(dir,'backup');
  const destination=join(dir,'staging');
  await writeFile(join(dir,'database.dump'),'Запись инвентаризации от 7 ноября.\n'.repeat(10000));
  await packBackup('native',dir,['database.dump'],backup,keys);
  const previous=process.env.SITE_BACKUP_MAX_COMPRESSION_RATIO;
  process.env.SITE_BACKUP_MAX_COMPRESSION_RATIO='2';
  try {
    await assert.rejects(unpackBackup(backup,destination,keys),/invalid/i);
    await assert.rejects(stat(destination),{code:'ENOENT'});
  } finally {
    if(previous===undefined) delete process.env.SITE_BACKUP_MAX_COMPRESSION_RATIO;
    else process.env.SITE_BACKUP_MAX_COMPRESSION_RATIO=previous;
  }
});

async function legacyTar(entries:ReadonlyArray<{name:string;data:Buffer;linkname?:string}>) {
  const tar=pack();
  const chunks:Buffer[]=[];
  const reading=(async()=>{ for await(const bytes of tar) chunks.push(bytes as Buffer); })();
  for(const {name,data,linkname} of entries) {
    const header={name,size:data.length,type:linkname ? 'symlink' : 'file',linkname} as const;
    tar.entry(header,data);
  }
  tar.finalize();
  await reading;
  return gzipSync(Buffer.concat(chunks));
}

test('legacy signed backups still restore after their read-only authentication pass',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'taskcup-legacy-backup-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'legacy');
  const data=Buffer.from('PGDMP\0Копия после первого выпуска');
  const hash=createHash('sha256').update(data).digest('hex');
  const aggregate=createHash('sha256').update(JSON.stringify(['database.dump',data.length,hash])+'\n').digest();
  const keyId=keys.active;
  const signature=createHmac('sha256',keys.get(keyId))
    .update(JSON.stringify(['taskcup.site-backup.v1','native',keyId,1])).update(aggregate).digest('hex');
  const manifest=Buffer.from(JSON.stringify({version:1,format:'native',keyId,files:1,signature}));
  await writeFile(path,await legacyTar([{name:'database.dump',data},{name:'manifest.json',data:manifest}]));
  const destination=join(dir,'restored');
  assert.equal(await unpackBackup(path,destination,keys),'native');
  assert.deepEqual(await readFile(join(destination,'database.dump')),data);
});

test('an unsigned legacy archive above the inflation ratio never creates a staging file',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'taskcup-untrusted-backup-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const archive=join(dir,'unsigned');
  const destination=join(dir,'staging');
  const data=Buffer.alloc(4*1024*1024);
  const manifest=Buffer.from(JSON.stringify({version:1,format:'native',keyId:keys.active,files:1,signature:'0'.repeat(64)}));
  await writeFile(archive,await legacyTar([{name:'database.dump',data},{name:'manifest.json',data:manifest}]));
  await assert.rejects(unpackBackup(archive,destination,keys),/invalid/i);
  await assert.rejects(stat(destination),{code:'ENOENT'});
});

test('legacy archive entry validation rejects paths, links, duplicates and a bad footer without writing files',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'taskcup-archive-entries-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const archive=join(dir,'legacy');
  const destination=join(dir,'staging');
  const dump={name:'database.dump',data:Buffer.from('PGDMP\0Пробное восстановление')};
  const extras=[
    {name:'attachments/../../unexpected',data:Buffer.from('test')},
    {name:'/tmp/unexpected',data:Buffer.from('test')},
    {name:attachment,data:Buffer.alloc(0),linkname:'../database.dump'},
    dump,
    {name:'manifest.json',data:Buffer.from('{manifest')},
  ];
  for(const item of extras) {
    await writeFile(archive,await legacyTar([dump,item]));
    await assert.rejects(unpackBackup(archive,destination,keys),/invalid/i,item.name);
    await assert.rejects(stat(destination),{code:'ENOENT'},item.name);
  }
});
