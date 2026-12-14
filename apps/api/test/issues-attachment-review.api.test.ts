import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fromBuffer } from 'yauzl';
import { AttachmentLegacyMigration } from '../src/modules/issues/attachment-legacy';
import { AttachmentThumbnails } from '../src/modules/issues/attachment-preview-thumbnails';
import { createApp } from '../src/bootstrap';
import { attachmentKeyStatus } from '../src/modules/issues';
import { SecretKeys } from '../src/modules/secrets';
import { eventually } from './fixtures/mail-test';
import type { AttachmentMaintenance, IssueAttachment } from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';

async function setup(t: TestContext) {
  const storage = await mkdtemp(join(tmpdir(), 'demo-review-'));
  const previous = process.env.ATTACHMENTS_DIR;
  process.env.ATTACHMENTS_DIR = storage;
  const fixture = await issueFixture(t);
  t.after(async () => {
    if (previous === undefined) delete process.env.ATTACHMENTS_DIR; else process.env.ATTACHMENTS_DIR = previous;
    await rm(storage, {recursive: true, force: true});
  });
  const issue = await response<{key: string; id: string}>(await fixture.request(fixture.member, fixture.list, 'POST', {title: 'Ревью вложений'}), 201);
  const prefix = '/issues/' + issue.key + '/attachments';
  async function uploadRaw(data: Buffer | string, name: string) {
    const form = new FormData();
    form.append('file', new Blob([typeof data === 'string' ? data : Uint8Array.from(data)]), name);
    return fetch(fixture.base + prefix, {method: 'POST', headers: {cookie: fixture.member.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1'}, body: form});
  }
  async function upload(data: Buffer | string, name: string) {
    const saved = await response<IssueAttachment>(await uploadRaw(data, name), 201);
    return {...saved, path: prefix + '/' + saved.id};
  }
  const get = (cookie: string, path: string, headers?: Record<string, string>) => fetch(fixture.base + path, {headers: {cookie, ...headers}});
  return {...fixture, storage, issue, prefix, upload, uploadRaw, get};
}

function rawZip(entries: {name: Buffer; attr?: number; flags?: number}[], claim?: number) {
  const central: Buffer[] = [];
  for (const e of entries) {
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE(0x031e, 4); h.writeUInt16LE(20, 6); h.writeUInt16LE(e.flags ?? 0, 8);
    h.writeUInt32LE(0, 16); h.writeUInt32LE(0, 20); h.writeUInt32LE(0, 24); h.writeUInt16LE(e.name.length, 28);
    h.writeUInt32LE((e.attr ?? 0o100644) << 16 >>> 0, 38); h.writeUInt32LE(0, 42);
    central.push(h, e.name);
  }
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0);
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  const n = claim ?? entries.length;
  eocd.writeUInt16LE(Math.min(n, 0xffff), 8); eocd.writeUInt16LE(Math.min(n, 0xffff), 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, cd, eocd]);
}

test('every attachment route enforces issue visibility', async t => {
  const {upload, get, outsider, prefix, issue} = await setup(t);
  const zip = await upload(rawZip([{name: Buffer.from('a.txt')}]), 'a.zip');
  const missing = prefix.replace(issue.key, issue.key.split('-')[0] + '-99999');
  for (const suffix of ['', '/meta', '/preview', '/thumbnail', '/expand/raw', '/expand/human']) {
    const hidden = await get(outsider.cookie, zip.path + suffix);
    const none = await get(outsider.cookie, missing + '/' + zip.id + suffix);
    assert.equal(hidden.status, 404);
    assert.equal(none.status, 404);
    t.diagnostic(`route ${suffix || '/'} hidden=${hidden.status} ${await hidden.text()} | none=${none.status} ${await none.text()}`);
  }
  for (const path of [prefix, prefix + '/download-all']) {
    const hidden = await get(outsider.cookie, path);
    const none = await get(outsider.cookie, path.replace(issue.key, issue.key.split('-')[0] + '-99999'));
    t.diagnostic(`route ${path} hidden=${hidden.status} ${(await hidden.text()).slice(0, 120)} | none=${none.status} ${(await none.text()).slice(0, 120)}`);
  }
});

test('REVIEW archive expansion edge cases', async t => {
  const {upload, get, member} = await setup(t);
  const cases: Record<string, Buffer> = {
    slip: rawZip([{name: Buffer.from('ok.txt')}, {name: Buffer.from('../../evil.sh')}]),
    absolute: rawZip([{name: Buffer.from('/etc/passwd')}]),
    backslash: rawZip([{name: Buffer.from('dir\\file.txt')}]),
    symlink: rawZip([{name: Buffer.from('link'), attr: 0o120777}]),
    cp437: rawZip([{name: Buffer.from([0x8e, 0xa0, 0x2e, 0x74, 0x78, 0x74])}]),
    utf8flag: rawZip([{name: Buffer.from('отчёт.txt'), flags: 0x800}]),
    badutf8: rawZip([{name: Buffer.from([0xff, 0xfe, 0x41]), flags: 0x800}]),
    many: rawZip(Array.from({length: 2500}, (_, i) => ({name: Buffer.from('f' + i + '.txt')}))),
    overclaim: rawZip([{name: Buffer.from('x.txt')}], 60000),
    html: rawZip([{name: Buffer.from('<img src=x onerror=alert(1)>.html')}]),
  };
  for (const [label, bytes] of Object.entries(cases)) {
    const a = await upload(bytes, label + '.zip');
    const started = performance.now();
    const res = await get(member.cookie, a.path + '/expand/raw');
    const body = await res.text();
    t.diagnostic(`${label}: ${a.contentType} -> ${res.status} in ${(performance.now() - started).toFixed(0)}ms ${body.slice(0, 160)}`);
    if (label === 'overclaim') { assert.equal(res.status, 400); continue; }
    assert.equal(res.status, 200, label + ': ' + body);
    const entries = (JSON.parse(body) as {entries: {name: string; unsafe: boolean}[]}).entries;
    if (['slip', 'absolute', 'backslash', 'symlink', 'badutf8', 'html'].includes(label)) {
      const unsafe = entries.at(-1)!;
      assert.equal(unsafe.unsafe, true, label);
      assert.doesNotMatch(unsafe.name, /(?:^\/|\\|(?:^|\/)\.\.(?:\/|$)|[<>])/u);
    }
    if (label === 'slip') assert.deepEqual(entries[0], {name: 'ok.txt', unsafe: false, directory: false, size: 0, compressedSize: 0});
    if (label === 'utf8flag') assert.equal(entries[0]?.name, 'отчёт.txt');
    if (label === 'cp437') assert.equal(entries[0]?.name, 'Äá.txt');
    if (label === 'many') assert.equal(entries.length, 1000);
  }
});

test('REVIEW filenames with paths/unicode and download-all names', async t => {
  const {upload, uploadRaw, get, member, prefix} = await setup(t);
  const names = ['../../etc/passwd.txt', 'C:\\Windows\\win.ini', 'счёт\u202Etxt.exe', 'й-NFD-\u0438\u0306.txt', 'CON', '.htaccess', ' пробел .txt', 'a'.repeat(300) + '.txt', 'x\u200b.txt', '\uFEFFbom.txt', 'emoji 😀.txt', 'nul\u0000.txt'];
  for (const name of names) {
    const res = await uploadRaw('hello', name);
    const body = await res.json() as {name?: string; error?: {code: string}};
    if (name.includes('\u202E')) assert.equal(body.name, 'счётtxt.exe');
    t.diagnostic(`upload ${JSON.stringify(name.slice(0, 40))} -> ${res.status} stored=${JSON.stringify(body.name?.slice(0, 40) ?? body.error)}`);
  }
  await upload('x', 'dup.txt');
  const zipRes = await get(member.cookie, prefix + '/download-all');
  t.diagnostic('zip status ' + zipRes.status + ' disposition ' + zipRes.headers.get('content-disposition'));
  const buf = Buffer.from(await zipRes.arrayBuffer());
  const entries = await new Promise<string[]>((resolve, reject) => fromBuffer(buf, {lazyEntries: true, strictFileNames: true}, (err, zip) => {
    if (err) return reject(err);
    const list: string[] = [];
    zip.on('entry', e => { list.push(e.fileName); zip.readEntry(); });
    zip.on('end', () => resolve(list));
    zip.on('error', reject);
    zip.readEntry();
  }));
  t.diagnostic('zip entries ' + JSON.stringify(entries));
  for (const e of entries) assert.ok(!e.includes('/') && !e.includes('\\') && !e.includes('..'), e);
  const multi = await get(member.cookie, prefix);
  const page = await multi.json() as {items: IssueAttachment[]};
  const first = page.items[0]!;
  const r = await get(member.cookie, prefix + '/' + first.id, {range: 'bytes=0-1,3-4'});
  t.diagnostic('multi-range -> ' + r.status);
});

test('REVIEW legacy sealing races with deletes and reads', async t => {
  const {app, db, storage, issue, member, get, prefix, request} = await setup(t);
  const {rows: [row]} = await db.pool.query<{id: string}>('SELECT id FROM issues WHERE id=$1', [issue.id]);
  assert.ok(row);
  const ids: string[] = [];
  const payloads = new Map<string, Buffer>();
  for (let i = 0; i < 40; i++) {
    const id = randomUUID();
    const payload = randomBytes(300_000 + i);
    payloads.set(id, payload);
    await writeFile(join(storage, id), payload);
    await db.pool.query(`INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview,sealed)
      VALUES($1,$2,$3,$4,'application/octet-stream',$5,false,false)`, [id, issue.id, member.id, 'legacy-' + i + '.bin', payload.length]);
    ids.push(id);
  }
  const migration = app.get(AttachmentLegacyMigration);
  const reads: Promise<string>[] = [];
  const deletes: Promise<number>[] = [];
  const work = [migration.purge(), migration.purge()];
  for (const [i, id] of ids.entries()) {
    if (i % 2) deletes.push(request(member, prefix + '/' + id, 'DELETE').then(r => r.status));
    else reads.push(get(member.cookie, prefix + '/' + id).then(async r => {
      const body = Buffer.from(await r.arrayBuffer());
      return r.status + (r.status === 200 && !body.equals(payloads.get(id)!) ? ':corrupt' : '');
    }));
  }
  const [readStatus, deleteStatus] = await Promise.all([Promise.all(reads), Promise.all(deletes), Promise.all(work)]);
  t.diagnostic('reads ' + JSON.stringify(readStatus.reduce<Record<string, number>>((m, s) => ({...m, [s]: (m[s] ?? 0) + 1}), {})));
  t.diagnostic('deletes ' + JSON.stringify(deleteStatus.reduce<Record<number, number>>((m, s) => ({...m, [s]: (m[s] ?? 0) + 1}), {})));
  await migration.purge();
  await delay(3000);
  const files = await readdir(storage);
  const deleted = ids.filter((_, i) => i % 2);
  const kept = ids.filter((_, i) => !(i % 2));
  t.diagnostic('orphans for deleted: ' + files.filter(f => deleted.some(id => f.startsWith(id))).join(','));
  t.diagnostic('kept files ok: ' + kept.every(id => files.includes(id + '.sealed') && !files.includes(id)));
  const {rows} = await db.pool.query('SELECT count(*)::int AS n FROM issue_attachments WHERE NOT sealed');
  t.diagnostic('unsealed left ' + rows[0].n);
});

test('REVIEW key rotation retains readable originals and thumbnails after removing the old key', async t => {
  const {db, upload, uploadRaw, storage, get, member, admin, outsider, request} = await setup(t);
  const originalKey = process.env.TASKCUP_SECRET_ACTIVE_KEY!;
  const originalRing = process.env.TASKCUP_SECRET_KEYS!;
  const metadata = '/admin/attachments/maintenance';
  await db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [admin.id]);
  assert.equal((await request(outsider, metadata)).status, 403);
  assert.equal((await request(admin, metadata + '?invalid=1')).status, 400);

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=', 'base64');
  const payload = randomBytes(640_000);
  const files = [await upload(payload, 'ключ.bin'), await upload(png, 'Фотография.png')];
  const thumbnailPath = files[1]!.path + '/thumbnail';
  const thumbnail = await eventually(async () => {
    const result = await get(member.cookie, thumbnailPath);
    return result.ok ? Buffer.from(await result.arrayBuffer()) : undefined;
  }, 'Thumbnail was not generated');
  const names = [files[0]!.id, files[1]!.id, files[1]!.id + '.thumbnail'];
  const header = async (id: string) =>
    (await readFile(join(storage, id + '.sealed'))).toString('ascii', 8, 72).replace(/\0+$/, '');
  for (const id of names) assert.equal(await header(id), originalKey);

  const nextRing = 'v9:' + randomBytes(32).toString('base64');
  assert.equal((await attachmentKeyStatus(db.pool, new SecretKeys('v9', nextRing))).missingKeys, 2);
  const rotate = (ring: string) => promisify(execFile)(process.execPath,
    ['--import', 'tsx', join(__dirname, '../src/modules/secrets/rotate.ts')], {
      env: {...process.env, TASKCUP_SECRET_ACTIVE_KEY: 'v9', TASKCUP_SECRET_KEYS: ring},
    });
  await assert.rejects(rotate(nextRing), /Attachment keys are missing/);
  await assert.rejects(rotate(originalRing + ',' + nextRing), /Keep all existing keys/);
  assert.equal((await uploadRaw('Файл со старой реплики', 'Старый.txt')).status, 503);
  assert.equal((await db.pool.query('SELECT 1 FROM issue_attachments')).rowCount, 2);
  const orphan = join(storage, '.rotation-' + randomUUID());
  await writeFile(orphan, 'Оборванная перешифровка');
  const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
  await utimes(orphan, old, old);
  async function withReplica(ring: string, verify: (base: string) => Promise<void>) {
    process.env.TASKCUP_SECRET_ACTIVE_KEY = 'v9';
    process.env.TASKCUP_SECRET_KEYS = ring;
    const replica = await createApp();
    try {
      await replica.listen(0, '127.0.0.1');
      await verify((await replica.getUrl()) + '/api');
    } finally {
      await replica.close();
      process.env.TASKCUP_SECRET_ACTIVE_KEY = originalKey;
      process.env.TASKCUP_SECRET_KEYS = originalRing;
    }
  }
  await withReplica(originalRing + ',' + nextRing, async base => {
    await eventually(async () => {
      const {keys: status} = await response<AttachmentMaintenance>(await fetch(base + metadata, {
        headers: {cookie: admin.cookie},
      }), 200);
      return status.filesOnOldKeys === 0 && status.thumbnailsOnOldKeys === 0 || undefined;
    }, 'Files remained on the retired key');
    await assert.rejects(readFile(orphan), {code: 'ENOENT'});
  });
  for (const id of names) assert.equal(await header(id), 'v9');
  assert.match((await rotate(nextRing)).stdout, /filesOnOldKeys: 0/);
  await withReplica(nextRing, async base => {
    for (const [path, expected] of [[files[0]!.path, payload], [files[1]!.path, png], [thumbnailPath, thumbnail]] as const) {
      const result = await fetch(base + path, {headers: {cookie: member.cookie}});
      assert.equal(result.status, 200);
      assert.deepEqual(Buffer.from(await result.arrayBuffer()), expected);
    }
  });
});

test('REVIEW S3 endpoint SSRF validation', async t => {
  const {db, admin, request} = await setup(t);
  await db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [admin.id]);
  for (const endpoint of ['http://169.254.169.254', 'http://127.0.0.1:9000', 'http://[::ffff:127.0.0.1]', 'http://0x7f000001', 'http://localhost:9000', 'http://metadata.google.internal', 'http://10.0.0.1', 'file:///etc', 'http://user:pw@example.com']) {
    const res = await request(admin, '/admin/attachments/storage', 'PUT', {driver: 's3', endpoint, region: 'us-east-1', bucket: 'bucket-a', accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secretsecret'});
    assert.equal(res.status, 400, endpoint);
    t.diagnostic(`${endpoint} -> ${res.status} ${(await res.text()).slice(0, 120)}`);
    await request(admin, '/admin/attachments/storage', 'PUT', {driver: 'local'});
  }
});

test('REVIEW broken image stops after three decoder failures', async t => {
  const {app, db, upload, get, member} = await setup(t);
  const broken = Buffer.from('89504e470d0a1a0a0000000d4948445200000040000000400802000000', 'hex');
  const file = await upload(broken, 'Битый.png');
  assert.equal(file.preview, true);
  const worker = app.get(AttachmentThumbnails);
  for (let i = 0; i < 4; i++) {
    await db.pool.query("UPDATE issue_attachments SET thumbnail_attempt_at='-infinity' WHERE id=$1", [file.id]);
    await worker['run'](AbortSignal.timeout(10000), file.id).catch(() => undefined);
  }
  const {rows: [row]} = await db.pool.query<{thumbnail_failures: number}>('SELECT thumbnail_failures FROM issue_attachments WHERE id=$1', [file.id]);
  assert.equal(row?.thumbnail_failures, 3);
  const meta = await response<IssueAttachment>(await get(member.cookie, file.path + '/meta'), 200);
  assert.equal(meta.thumbnailStatus, 'unavailable');
  assert.equal((await get(member.cookie, file.path + '/thumbnail')).status, 404);
});
