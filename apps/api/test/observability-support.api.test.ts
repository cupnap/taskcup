import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { Logger } from '@nestjs/common';
import { fromBuffer, type Entry, type ZipFile } from 'yauzl';
import { issueFixture, rejected, response } from './issues-fixture';

const root = '/admin/observability';

async function administrator(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  return f;
}

async function filesIn(buffer: Buffer) {
  const zip = await new Promise<ZipFile>((resolve,reject) =>
    fromBuffer(buffer,{lazyEntries:true,autoClose:false},(error,file)=>error ? reject(error) : resolve(file)));
  try {
    const files = new Map<string,string>();
    for (let index = 0; index < zip.entryCount; index++) {
      const next = once(zip,'entry');
      zip.readEntry();
      const [entry] = await next as [Entry];
      const readable = await new Promise<NodeJS.ReadableStream>((resolve,reject) =>
        zip.openReadStream(entry,(error,stream)=>error ? reject(error) : resolve(stream)));
      const chunks: Buffer[] = [];
      for await (const chunk of readable) chunks.push(Buffer.from(chunk));
      assert.ok(!files.has(entry.fileName));
      const contents = Buffer.concat(chunks);
      assert.equal(crc32(contents),entry.crc32);
      files.set(entry.fileName,contents.toString('utf8'));
    }
    return files;
  } finally {
    zip.close();
  }
}

test('support ZIP contains fixed diagnostic sections and no credentials, raw logs or issue data',async t=>{
  const f = await administrator(t);
  await rejected(await f.request(f.member,root+'/support'),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,root+'/support?attachment=environment'),400,'INVALID_INPUT');
  const marker = 'Клиент Северный склад ' + randomUUID();
  const email = 'private-' + randomUUID() + '@example.test';
  const userAgent = 'Contact: ' + email;
  const {id:issueId} = await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:marker}),201);
  Logger.warn({message:marker,from:email,route:'/issues/'+issueId,cookie:f.admin.cookie},'Database');
  await fetch(f.base+'/private-'+encodeURIComponent(marker),{headers:{'user-agent':userAgent}});
  const archive = await fetch(f.base+root+'/support',{headers:{cookie:f.admin.cookie,'user-agent':userAgent}});
  assert.equal(archive.status,200);
  assert.match(archive.headers.get('cache-control') ?? '',/no-store/);
  assert.equal(archive.headers.get('content-type'),'application/zip');
  assert.equal(archive.headers.get('content-disposition'),'attachment; filename="taskcup-support.zip"');
  const bytes = Buffer.from(await archive.arrayBuffer());
  assert.ok(bytes.length < 1024 * 1024);
  const files = await filesIn(bytes);
  assert.deepEqual([...files.keys()].sort(),['health.json','jobs.json','log-analysis.json','logs.json','profile.json']);
  for (const name of files.keys()) {
    const source = files.get(name)!;
    assert.ok(JSON.parse(source));
    for (const forbidden of [marker,encodeURIComponent(marker),email,f.admin.cookie.slice(16),issueId,f.admin.id,f.main.id]) {
      assert.ok(!source.includes(forbidden),name+' leaked '+forbidden);
    }
  }
  const audit = await response<{items:{action:string;details:unknown}[]}>(await f.request(f.admin,'/admin/audit?action=observability.support'),200);
  assert.deepEqual(audit.items.map(row=>row.details),[{method:'GET',route:root+'/support'}]);
});

test('resource snapshot and safe log analysis require the diagnostics permission',async t=>{
  const f = await administrator(t);
  for (const path of ['/profile','/logs']) await rejected(await f.request(f.member,root+path),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,root+'/profile?path=мусор'),400,'INVALID_INPUT');
  const profile = await response<{runtime:{rssBytes:number};resources:unknown[];http:unknown[]}>(await f.request(f.admin,root+'/profile'),200);
  assert.ok(profile.runtime.rssBytes > 0);
  assert.ok(Array.isArray(profile.resources));
  assert.ok(profile.http.length > 0);
  const probe = 'operator-'+randomUUID()+'@example.test';
  Logger.warn(probe,'Database');
  const scan = await response<{inspected:number;patterns:{component:string;count:number}[]}>(await f.request(f.admin,root+'/logs?component=database'),200);
  assert.ok(scan.inspected > 0);
  assert.ok(scan.patterns.some(item=>item.component==='database' && item.count>=1));
  assert.ok(!JSON.stringify(scan).includes(probe));
  await rejected(await f.request(f.admin,root+'/logs?component=текст'),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,root+'/logs?hostname=текст'),400,'INVALID_INPUT');
});

test('bounded CPU profiling admits one capture, audits its completion and rejects unsafe inputs',async t=>{
  const f = await administrator(t);
  const endpoint = root+'/profile/cpu';
  await rejected(await f.request(f.member,endpoint,'POST',{durationMs:100}),403,'FORBIDDEN');
  for (const input of [{durationMs:0},{durationMs:2500},{durationMs:'100'},{durationMs:100,filename:'/etc/passwd'}]) {
    await rejected(await f.request(f.admin,endpoint,'POST',input),400,'INVALID_INPUT');
  }
  await f.db.pool.query("UPDATE sessions SET admin_verified_until=now()+interval '5 minutes' WHERE user_id=$1",[f.admin.id]);
  const capture = () => f.request(f.admin,endpoint,'POST',{durationMs:700});
  const attempts = await Promise.all([capture(),capture()]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  const result = await response<{durationMs:number;samples:number;groups:{name:string;samples:number}[]}>(attempts.find(r=>r.status===200)!,200);
  assert.ok(result.durationMs >= 500 && result.samples > 0);
  assert.equal(result.groups.reduce((sum,group)=>sum+group.samples,0),result.samples);
  assert.ok(result.groups.every(group=>['taskcup','dependency','runtime','compiler','garbageCollector','idle','other'].includes(group.name)));
  assert.ok(!JSON.stringify(result).includes('/work'));
  const {CpuProfiler} = await import('../src/modules/observability-support/profile');
  const profiler = f.app.get(CpuProfiler);
  const realCapture = profiler.capture.bind(profiler);
  let observed!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve=>{ observed=resolve; });
  const authorized = new Promise<void>(resolve=>{ release=resolve; });
  profiler.capture = async (...args) => {
    const sampled = realCapture(...args);
    observed();
    const result = await sampled;
    await authorized;
    return result;
  };
  const inFlight = f.request(f.admin,endpoint,'POST',{durationMs:100});
  await Promise.race([started,inFlight.then(res=>{
    throw Error('Capture returned before profiling started: '+res.status);
  })]);
  try {
    await f.db.pool.query('UPDATE sessions SET admin_verified_until=now() WHERE user_id=$1',[f.admin.id]);
  } finally {
    release();
  }
  await rejected(await inFlight,403,'ADMIN_VERIFICATION_REQUIRED');
  const audit = await response<{items:{details:unknown}[]}>(await f.request(f.admin,'/admin/audit?action=observability.support'),200);
  assert.deepEqual(audit.items.map(row=>row.details),[{method:'POST',route:endpoint}]);
});


test('review: a database lock timeout reaches the safe diagnostic scanner', async t=>{
  const f = await administrator(t);
  await f.db.pool.query(`CREATE FUNCTION review_lock_timeout() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'private warehouse SQL context' USING ERRCODE='55P03'; END $$;
    CREATE TRIGGER review_insert BEFORE INSERT ON issues FOR EACH ROW EXECUTE FUNCTION review_lock_timeout()`);
  await rejected(await f.request(f.admin,f.list,'POST',{title:'Приёмка поставки'}),503,'SERVICE_UNAVAILABLE');
  const scan=await response<{patterns:{pattern:string}[]}>(await f.request(f.admin,root+'/logs'),200);
  assert.ok(scan.patterns.some(x=>x.pattern==='databaseTimeout'));
  assert.ok(!JSON.stringify(scan).includes('private warehouse SQL context'));
});
