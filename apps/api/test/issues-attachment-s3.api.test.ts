import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import type { AttachmentMaintenance } from '@taskcup/shared';
import { createApp } from '../src/bootstrap';
import { attachmentKeyStatus, requestAttachmentRotation } from '../src/modules/issues';
import { tokenHash } from '../src/core';
import { AttachmentS3 } from '../src/modules/issues/attachment-s3';
import { s3Headers } from '../src/modules/issues/attachment-s3-client';
import { AttachmentStorage } from '../src/modules/issues/attachment-storage';
import { rotateSecrets, SecretKeys, SecretStore } from '../src/modules/secrets';
import { issueFixture, rejected, response } from './issues-fixture';

const settings = '/admin/attachments/storage';
const credentials = {accessKeyId: 'local-taskcup-key', secretAccessKey: 'local-taskcup-secret-for-s3-fixture'};

async function setup(t: TestContext, poolSize?: number) {
  const endpoint = process.env.ATTACHMENT_S3_FIXTURE;
  assert.ok(endpoint, 'S3 fixture compose override is required');
  const storage = await mkdtemp(join(tmpdir(), 'taskcup-s3-test-'));
  const environment = {
    ATTACHMENTS_DIR: storage,
    OUTBOUND_ALLOWLIST: new URL(endpoint).hostname,
    ...(poolSize ? {DATABASE_POOL_SIZE: String(poolSize)} : {}),
  };
  const previous = Object.keys(environment).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, environment);
  const fixture = await issueFixture(t);
  t.after(async () => {
    await fetch(endpoint + '/test/online');
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(storage, {recursive: true, force: true});
  });
  const {admin, member, request, db, list} = fixture;
  await db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [admin.id]);
  const issue = await response<{key: string}>(await request(member, list, 'POST', {title: 'Сверить резервные копии'}), 201);
  const url = '/issues/' + issue.key + '/attachments';
  const store = {driver: 's3', region: 'us-east-1', endpoint, bucket: 'taskcup-attachments', prefix: 'тест/' + randomUUID()};
  const objectPath = (id: string) => '/taskcup-attachments/' + store.prefix.split('/').map(encodeURIComponent).join('/') + '/attachments/' + id;
  const stored = async (id: string) => Buffer.from(await (await fetch(endpoint + '/test/object/' + encodeURIComponent(objectPath(id)))).arrayBuffer());
  const requests = async (id: string) => (await fetch(endpoint + '/test/requests/' + encodeURIComponent(objectPath(id)))).json() as Promise<string[]>;
  const mode = async (name: 'offline' | 'online' | 'hold' | 'drop') => assert.ok((await fetch(endpoint + '/test/' + name)).ok);
  async function upload(content: Buffer) {
    const form = new FormData();
    form.append('file', new Blob([Uint8Array.from(content)]), 'Копия ведомости.bin');
    return response<{id: string}>(await fetch(fixture.base + url, {
      method: 'POST',
      headers: {cookie: member.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1'},
      body: form,
    }), 201);
  }
  return {...fixture, url, store, storage, upload, stored, requests, mode};
}

async function eventually(check: () => Promise<boolean>, message: string, deferredMs = 0) {
  const end = performance.now() + deferredMs + 12000;
  do {
    if (await check()) return;
    await setTimeout(50);
  } while (performance.now() < end);
  assert.fail(message);
}

test('S3 storage settings are admin-only, validate fields, and keep credentials out of responses and audit', async (t) => {
  const {admin, outsider, request, store, db, base} = await setup(t);
  await rejected(await request(outsider, settings), 403, 'FORBIDDEN');
  assert.deepEqual(await response(await request(admin, settings), 200), {driver: 'local'});
  await rejected(await request(admin, settings, 'PUT', store), 400, 'INVALID_INPUT');
  for (const payload of [
    {...store, endpoint: 'http://login:pass@attachment-s3:9010'},
    {...store, endpoint: 'file:///etc/passwd'},
    {...store, endpoint: 'http://attachment-s3:9010/?x=1'},
    {...store, endpoint: 'http://169.254.169.254'},
    {...store, bucket: '..'},
    {...store, prefix: '../перенос'},
    {...store, accessKeyId: credentials.accessKeyId},
  ]) await rejected(await request(admin, settings, 'PUT', payload), 400, 'INVALID_INPUT');
  await db.pool.query("UPDATE policy_settings SET outgoing_domains=ARRAY['other.test']");
  await rejected(await request(admin, settings, 'PUT', {...store,...credentials}), 400, 'INVALID_INPUT');
  await db.pool.query('UPDATE policy_settings SET outgoing_domains=ARRAY[$1::text]', [new URL(store.endpoint).hostname]);
  const expected = {...store, credentialsConfigured: true};
  assert.deepEqual(await response(await request(admin, settings, 'PUT', {...store, ...credentials}), 200), expected);
  assert.deepEqual(await response(await request(admin, settings, 'PUT', store), 200), expected);
  assert.deepEqual(await response(await request(admin, settings), 200), expected);
  const {rows} = await db.pool.query("SELECT * FROM audit_entries WHERE action='issue.attachments.manage'");
  assert.equal(rows.length, 2);
  const audit = JSON.stringify(rows);
  for (const value of Object.values(credentials)) assert.ok(!audit.includes(value));
  const result = await db.pool.query("SELECT * FROM integration_secrets WHERE namespace='issue-attachment-s3'");
  assert.equal(result.rowCount, 1);
  for (const value of Object.values(credentials)) assert.ok(!JSON.stringify(result.rows).includes(value));
  async function byToken(scope: 'read' | 'system:admin', method = 'GET') {
    const secret = 'trk_' + randomBytes(32).toString('base64url');
    await db.pool.query(
      "INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at) VALUES($1,$2,'S3 storage',$3,now()+interval '1 day')",
      [admin.id, tokenHash(secret), [scope]],
    );
    return fetch(base + settings, {
      method, headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
      body: method === 'PUT' ? JSON.stringify(store) : undefined,
    });
  }
  await rejected(await byToken('read'), 403, 'FORBIDDEN');
  await rejected(await byToken('read', 'PUT'), 403, 'FORBIDDEN');
  assert.deepEqual(await response(await byToken('system:admin'), 200), expected);
  assert.deepEqual(await response(await byToken('system:admin', 'PUT'), 200), expected);
  type Method = {'x-permission': string; 'x-token-scopes': string[]; requestBody?: object};
  const spec = await response<{paths: Record<string, {get: Method; put: Method}>}>(await fetch(base + '/openapi.json'), 200);
  const endpoint = spec.paths[settings]!;
  for (const method of [endpoint.get, endpoint.put]) {
    assert.equal(method['x-permission'], 'issue.attachments.manage');
    assert.deepEqual(method['x-token-scopes'], ['system:admin']);
  }
  assert.ok(endpoint.put.requestBody);
});

test('S3 offline upload survives worker restart and a storage switch, and retries encrypted upload and deletion', async (t) => {
  const {app, admin, viewer, outsider, request, db, store, upload, url, storage, stored, requests, mode} = await setup(t);
  // More than one encryption chunk and the default outbound response limit.
  const content = Buffer.concat(Array.from({length: 28000}, (_, index) =>
    Buffer.from('Склад ' + index + '. Резервная инвентаризация.\n')));
  await response(await request(admin, settings, 'PUT', {...store, ...credentials}), 200);
  await mode('offline');
  const remote = await upload(content);
  const route = url + '/' + remote.id;
  await eventually(async () => (await requests(remote.id)).includes('PUT'), 'S3 PUT should start while provider is unavailable');
  assert.ok((await readdir(storage)).includes(remote.id + '.sealed'));
  assert.deepEqual(Buffer.from(await (await request(viewer, route)).arrayBuffer()), content);
  await rejected(await request(outsider, route), 404, 'NOT_FOUND');
  await response(await request(admin, settings, 'PUT', {driver: 'local'}), 200);
  const local = await upload(Buffer.from('Хранится локально'));
  assert.deepEqual(await requests(local.id), []);
  await app.get(AttachmentS3).onModuleDestroy();
  await mode('online');
  const restarted = new AttachmentS3(db, app.get(AttachmentStorage), app.get(SecretStore));
  restarted.onApplicationBootstrap();
  try {
    await eventually(async () => !(await readdir(storage)).includes(remote.id + '.sealed'), 'successful retry must unlink the spool');
    const ciphertext = await stored(remote.id);
    assert.ok(ciphertext.length > content.length);
    assert.ok(!ciphertext.includes(content.subarray(0, 100)));
    assert.deepEqual(Buffer.from(await (await request(viewer, route)).arrayBuffer()), content);
    assert.ok((await requests(remote.id)).filter(method => method === 'GET').length > 1);
    await mode('offline');
    await response(await request(admin, route, 'DELETE'), 204);
    await eventually(async () => (await requests(remote.id)).includes('DELETE'), 'S3 deletion must be attempted while offline');
    assert.ok((await stored(remote.id)).length > 0);
    await rejected(await request(viewer, route), 404, 'NOT_FOUND');
    await mode('online');
    await eventually(async () => !(await db.pool.query(
      'SELECT 1 FROM issue_attachment_s3_objects WHERE attachment_id=$1', [remote.id],
    )).rowCount, 'successful deletion must clear the tombstone');
    assert.equal((await stored(remote.id)).length, 0);
  } finally {
    await restarted.onModuleDestroy();
  }
});

test('S3 keeps a cloned attachment readable after its original work item is permanently deleted', {timeout:90_000}, async t => {
  const {admin,member,viewer,request,db,store,upload,url,storage,stored,requests,mode} = await setup(t);
  await response(await request(admin,settings,'PUT',{...store,...credentials}),200);
  const content = Buffer.from('Складская ведомость — проверенная копия');
  const original = await upload(content);
  await eventually(async () => !(await readdir(storage)).includes(original.id + '.sealed'), 'the original should be in S3');
  const path = url.replace(/\/attachments$/u,'');
  await mode('offline');
  const copy = await response<{key:string}>(await request(member,path+'/clone','POST',{includeAttachments:true}),201);
  const copyPath = '/issues/'+copy.key+'/attachments';
  const {items} = await response<{items:{id:string}[]}>(await request(viewer,copyPath),200);
  assert.equal(items.length,1);
  await response(await request(admin,path,'DELETE'),204);
  await response(await request(admin,path+'/purge-trash','POST',{confirm:true}),204);
  await mode('online');
  const download = await request(viewer,copyPath+'/'+items[0]!.id);
  assert.equal(download.status,200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()),content);
  assert.ok(!(await requests(original.id)).includes('DELETE'));
  await response(await request(admin,copyPath+'/'+items[0]!.id,'DELETE'),204);
  const originalJob = async () => (await db.pool.query<{state:string;attempts:number;graceMs:number}>(`SELECT state,attempts,
    greatest(0,extract(epoch FROM uncertain_until-clock_timestamp())*1000)::float8 AS "graceMs"
    FROM issue_attachment_s3_objects WHERE attachment_id=$1`, [original.id])).rows[0];
  // A retried upload can remain protected until the earlier unanswered PUT can no longer recreate the object.
  const remainingGrace = (await originalJob())?.graceMs ?? 0;
  assert.ok(remainingGrace <= 45_000, 'the small fixture upload should have a bounded S3 cleanup grace period');
  try {
    await eventually(async () => (await stored(original.id)).length === 0 && !await originalJob(),
      'the final reference should release the remote bytes and the original tombstone', remainingGrace);
  } catch (error) {
    t.diagnostic(JSON.stringify({job:await originalJob(),methods:await requests(original.id)}));
    throw error;
  }
  assert.equal((await db.pool.query('SELECT FROM issue_attachment_s3_objects WHERE attachment_id=$1',[items[0]!.id])).rowCount,0);
});

test('S3 delete during the in-flight upload removes the object after the write completes', async (t) => {
  const {admin, viewer, request, store, upload, url, stored, requests, mode} = await setup(t, 1);
  await response(await request(admin, settings, 'PUT', {...store, ...credentials}), 200);
  await mode('hold');
  const file = await upload(Buffer.from('Проверяем удаление во время загрузки.'));
  const route = url + '/' + file.id;
  await eventually(async () => (await stored(file.id)).length > 0, 'the S3 write must reach the remote provider');
  await response(await request(admin, route, 'DELETE'), 204);
  await rejected(await request(viewer, route), 404, 'NOT_FOUND');
  await mode('online');
  await eventually(async () => (await requests(file.id)).includes('DELETE') && (await stored(file.id)).length === 0,
    'the object written during deletion must be cleaned up');
});

test('S3 successful retry keeps the cleanup grace period for an earlier unacknowledged write', async (t) => {
  const {admin, request, db, store, upload, url, stored, mode, storage} = await setup(t);
  await response(await request(admin, settings, 'PUT', {...store, ...credentials}), 200);
  await mode('drop');
  const file = await upload(Buffer.from('Провайдер принял файл и разорвал соединение.'));
  await eventually(async () => {
    const {rows: [row]} = await db.pool.query<{attempts: number}>(
      'SELECT attempts FROM issue_attachment_s3_objects WHERE attachment_id=$1', [file.id],
    );
    return !!row?.attempts && (await stored(file.id)).length > 0;
  }, 'the first write must reach the provider even though the response was lost');
  await mode('online');
  await eventually(async () => !(await readdir(storage)).includes(file.id + '.sealed'), 'retry must confirm the object');
  const {rows: [row]} = await db.pool.query<{deferred: boolean}>(
    'SELECT coalesce(uncertain_until > now(),false) AS deferred FROM issue_attachment_s3_objects WHERE attachment_id=$1',
    [file.id],
  );
  assert.equal(row?.deferred, true, 'a later PUT response cannot confirm the outcome of the first request');
  await response(await request(admin, url + '/' + file.id, 'DELETE'), 204);
  assert.ok((await stored(file.id)).length > 0);
  await db.pool.query("UPDATE issue_attachment_s3_objects SET uncertain_until=now() WHERE attachment_id=$1", [file.id]);
  await eventually(async () => (await stored(file.id)).length === 0, 'cleanup should run after grace period');
});

test('S3 rotation recovers after an outage and restart and reads with only the new key', async t => {
  const {app, admin, viewer, db, request, store, upload, url, stored, requests, mode} = await setup(t);
  const maintenance = '/admin/attachments/maintenance';
  await response(await request(admin, settings, 'PUT', {...store, ...credentials}), 200);
  const bytes = randomBytes(640_000);
  await mode('offline');
  const file = await upload(bytes);
  await eventually(async () => {
    const {storage} = await response<AttachmentMaintenance>(await request(admin, maintenance), 200);
    return storage.uploads === 1 && storage.errors === 1;
  }, 'Admin did not see the failed upload');
  await mode('online');
  await eventually(async () => (await db.pool.query(
    "SELECT 1 FROM issue_attachment_s3_objects WHERE attachment_id=$1 AND state='ready'", [file.id],
  )).rowCount === 1, 'The original did not reach S3');
  const oldKey = process.env.TASKCUP_SECRET_ACTIVE_KEY!;
  const oldRing = process.env.TASKCUP_SECRET_KEYS!;
  const newRing = 'v9:' + randomBytes(32).toString('base64');
  const both = oldRing + ',' + newRing;
  const keys = new SecretKeys('v9', both);
  // The replacement API instances use the full ring before the CLI rewrites S3 credentials.
  await app.get(AttachmentS3).onModuleDestroy();
  await rotateSecrets(db.pool, new SecretStore(keys));
  await requestAttachmentRotation(db.pool, keys);

  async function replica(ring: string, verify: (path: string) => Promise<void>) {
    process.env.TASKCUP_SECRET_ACTIVE_KEY = 'v9';
    process.env.TASKCUP_SECRET_KEYS = ring;
    const app = await createApp();
    try {
      await app.listen(0, '127.0.0.1');
      await verify((await app.getUrl()) + '/api' + url + '/' + file.id);
    } finally {
      await app.close();
      process.env.TASKCUP_SECRET_ACTIVE_KEY = oldKey;
      process.env.TASKCUP_SECRET_KEYS = oldRing;
    }
  }
  await mode('offline');
  await replica(both, async () => {
    await eventually(async () => (await requests(file.id)).includes('GET'), 'Rotation did not try to read S3');
    assert.equal((await attachmentKeyStatus(db.pool, keys)).filesOnOldKeys, 1);
  });
  await mode('online');
  await db.pool.query("UPDATE issue_attachments SET rotation_due_at='-infinity' WHERE id=$1", [file.id]);
  await replica(both, async path => {
    await eventually(async () => !(await attachmentKeyStatus(db.pool, keys)).filesOnOldKeys, 'Rotation did not resume');
    const {rows: [row]} = await db.pool.query<{object_key: string}>(
      'SELECT object_key FROM issue_attachment_s3_objects WHERE attachment_id=$1', [file.id],
    );
    assert.notEqual(row?.object_key, file.id);
    assert.equal((await stored(row!.object_key)).toString('ascii', 8, 72).replace(/\0+$/, ''), 'v9');
    assert.equal((await attachmentKeyStatus(db.pool, keys)).retiredOnOldKeys, 1);
    const result = await fetch(path, {headers: {cookie: viewer.cookie, range: 'bytes=262120-262180'}});
    assert.equal(result.status, 206);
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes.subarray(262120, 262181));
    await db.pool.query('UPDATE issue_attachment_s3_retired_objects SET due_at=clock_timestamp()');
    await eventually(async () => !(await attachmentKeyStatus(db.pool, keys)).retiredOnOldKeys, 'Previous generation was not deleted');
    assert.equal((await stored(file.id)).length, 0);
  });
  await replica(newRing, async path => {
    const result = await fetch(path, {headers: {cookie: viewer.cookie}});
    assert.equal(result.status, 200);
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
  });
});

test('S3 SigV4 signs a ranged GET using the canonical request format at https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html', () => {
  const headers = s3Headers(
    new URL('https://bucket.storage.example.test/test.txt'), 'us-east-1',
    {accessKeyId: 'fixture-s3-access-key', secretAccessKey: 'fixture-s3-signing-key'},
    'GET', {range: 'bytes=0-9'}, createHash('sha256').digest('hex'), new Date('2013-05-24T00:00:00Z'),
  );
  assert.match(headers.authorization, /Signature=3b65a760bde1445e3c5b473c732c9174664d73b4a9783e038f5cd26b05a02ff1$/);
});
