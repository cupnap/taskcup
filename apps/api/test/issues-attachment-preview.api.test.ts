import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { AttachmentStorage } from '../src/modules/issues/attachment-storage';
import type { IssueAttachment, IssueAttachmentSettings } from '@taskcup/shared';
import { issueFixture, rejected, response, type IssueTestUser } from './issues-fixture';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=',
  'base64',
);

async function setup(t: TestContext) {
  const storage = await mkdtemp(join(tmpdir(), 'taskcup-preview-test-'));
  const previous = process.env.ATTACHMENTS_DIR;
  process.env.ATTACHMENTS_DIR = storage;
  const fixture = await issueFixture(t);
  t.after(async () => {
    if (previous === undefined) delete process.env.ATTACHMENTS_DIR;
    else process.env.ATTACHMENTS_DIR = previous;
    await rm(storage, {recursive: true, force: true});
  });
  const issue = await response<{key: string}>(await fixture.request(
    fixture.member, fixture.list, 'POST', {title: 'Сверить вложения к разгрузке'},
  ), 201);
  const prefix = '/issues/' + issue.key + '/attachments';
  async function upload(data: Buffer | string, name: string, type = 'application/octet-stream') {
    const form = new FormData();
    form.append('file', new Blob([typeof data === 'string' ? data : Uint8Array.from(data)], {type}), name);
    const saved = await response<IssueAttachment>(await fetch(fixture.base + prefix, {
      method: 'POST',
      headers: {
        cookie: fixture.member.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1',
      },
      body: form,
    }), 201);
    return {...saved, path: prefix + '/' + saved.id};
  }
  function get(person: IssueTestUser, path: string, headers?: Record<string, string>) {
    return fetch(fixture.base + path, {headers: {cookie: person.cookie, ...headers}});
  }
  return {...fixture, storage, prefix, get, upload};
}

test('attachment previews sandbox UTF-8 text and PDF, preserve byte ranges, and conceal hidden files', async (t) => {
  const {viewer, outsider, get, upload, prefix} = await setup(t);
  const html = '<script>parent.document.title = "Маршрут №42"</script>\nЗона №4';
  const text = await upload(html, 'накладная.txt', 'text/html');
  const preview = await get(viewer, text.path + '/preview');
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(preview.headers.get('x-content-type-options'), 'nosniff');
  assert.match(preview.headers.get('content-security-policy') ?? '', /(?:^|;\s*)sandbox(?:;|$)/);
  assert.match(preview.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.equal(preview.headers.get('cache-control'), 'private, no-store');
  assert.equal(await preview.text(), html);
  assert.match((await get(viewer, text.path)).headers.get('content-disposition') ?? '', /^attachment;/);

  const svg = await upload('<svg xmlns="http://www.w3.org/2000/svg"/>', 'табличка.svg', 'image/png');
  await rejected(await get(viewer, svg.path + '/preview'), 404, 'NOT_FOUND');
  const binary = await upload(Buffer.from([0x53, 0x21, 0x00, 0xff]), 'табличка.txt', 'text/plain');
  await rejected(await get(viewer, binary.path + '/preview'), 404, 'NOT_FOUND');

  const pdf = '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n';
  const report = await upload(pdf, 'акт приёмки.pdf', 'text/html');
  const partial = await get(viewer, report.path + '/preview', {range: 'bytes=0-7'});
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-type'), 'application/pdf');
  assert.equal(partial.headers.get('content-range'), 'bytes 0-7/' + pdf.length);
  assert.equal(await partial.text(), '%PDF-1.7');
  await rejected(await get(viewer, report.path + '/preview', {range: 'bytes=999-'}), 416, 'INVALID_RANGE');
  await rejected(await get(viewer, report.path + '/preview?autoplay=yes'), 400, 'INVALID_INPUT');
  await rejected(await get(viewer, prefix + '/broken/preview'), 400, 'INVALID_INPUT');
  const hidden = await response(await get(outsider, report.path + '/preview'), 404);
  assert.deepEqual(await response(await get(outsider, prefix + '/' + randomUUID() + '/preview'), 404), hidden);
});

test('attachment previews distinguish MP4 and WebM from other container types', async (t) => {
  const {viewer, get, upload} = await setup(t);
  // ISO base media file type box followed by a free box, and EBML header with DocType.
  const mp4 = Buffer.from('000000186674797069736f6d0000020069736f32617663310000000866726565', 'hex');
  const webm = Buffer.from('1a45dfa39f4286810142f7810142f2810442f381084282847765626d4287810442858102', 'hex');
  for (const [bytes, name, mime] of [[mp4, 'подъезд.mp4', 'video/mp4'], [webm, 'разгрузка.webm', 'video/webm']] as const) {
    const movie = await upload(bytes, name, 'text/html');
    assert.equal(movie.contentType, mime);
    const media = await get(viewer, movie.path + '/preview', {range: 'bytes=-4'});
    assert.equal(media.status, 206);
    assert.equal(media.headers.get('content-type'), mime);
    assert.deepEqual(Buffer.from(await media.arrayBuffer()), bytes.subarray(-4));
  }
  const avif = Buffer.from(mp4);
  avif.write('avif', 8);
  const wrong = await upload(avif, 'видео.mp4', 'video/mp4');
  await rejected(await get(viewer, wrong.path + '/preview'), 404, 'NOT_FOUND');
});

async function eventually(fn: () => Promise<boolean>) {
  const deadline = performance.now() + 5000;
  while (!(await fn())) {
    assert.ok(performance.now() < deadline, 'thumbnail worker exceeded its deadline');
    await setTimeout(35);
  }
}

test('attachment thumbnails decode only bounded rasters, respect visibility and settings, and are purged with originals', async (t) => {
  const {admin, db, outsider, viewer, request, get, upload, storage, prefix} = await setup(t);
  await db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [admin.id]);
  const settingsPath = '/admin/attachments';
  const settings = await response<IssueAttachmentSettings>(await request(admin, settingsPath), 200);
  await response(await request(admin, settingsPath, 'PUT', {...settings, thumbnails: false}), 200);
  const snap = await upload(png, 'Фото паллеты.png', 'image/png');
  await rejected(await get(viewer, snap.path + '/thumbnail'), 404, 'NOT_FOUND');
  await response(await request(admin, settingsPath, 'PUT', {...settings, thumbnails: true}), 200);
  const fresh = await upload(png, 'Фото упаковки.png', 'image/png');
  for (const attachment of [fresh, snap]) {
    let thumb = Buffer.alloc(0);
    await eventually(async () => {
      const res = await get(viewer, attachment.path + '/thumbnail');
      if (res.status === 404) return false;
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'image/webp');
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      thumb = Buffer.from(await res.arrayBuffer());
      return true;
    });
    assert.equal(thumb.toString('ascii', 8, 12), 'WEBP');
    const ciphertext = await readFile(join(storage, attachment.id + '.thumbnail.sealed'));
    assert.equal(ciphertext.includes(thumb), false);
    await rejected(await get(outsider, attachment.path + '/thumbnail'), 404, 'NOT_FOUND');
  }
  const corrupt = Buffer.from(png);
  corrupt.writeUInt32BE(200000, 16);
  const unsafe = await upload(corrupt, 'недостоверный.png', 'image/png');
  await rejected(await get(viewer, unsafe.path + '/thumbnail'), 404, 'NOT_FOUND');
  await rejected(await get(viewer, prefix + '/broken/thumbnail'), 400, 'INVALID_INPUT');
  await response(await request(admin, fresh.path, 'DELETE'), 204);
  await rejected(await get(viewer, fresh.path + '/thumbnail'), 404, 'NOT_FOUND');
  await eventually(async () => !(await readdir(storage)).some(path => path.startsWith(fresh.id)));
});

test('thumbnail job resumes after unavailable bytes and cannot republish a concurrently deleted attachment', async (t) => {
  const {admin, db, upload, request, get, storage} = await setup(t);
  await db.pool.query('UPDATE issue_attachment_settings SET thumbnails=false WHERE singleton');
  const queued = await upload(png, 'кадр выгрузки.png', 'image/png');
  const original = join(storage, queued.id + '.sealed');
  const offline = original + '.offline';
  await rename(original, offline);
  await db.pool.query('UPDATE issue_attachment_settings SET thumbnails=true WHERE singleton');
  await eventually(async () => {
    const {rows: [row]} = await db.pool.query<{leased: boolean}>(
      'SELECT NOT thumbnail_done AND thumbnail_attempt_at > statement_timestamp() AS leased FROM issue_attachments WHERE id=$1',
      [queued.id],
    );
    return row?.leased ?? false;
  });
  await rejected(await get(admin, queued.path + '/thumbnail'), 404, 'NOT_FOUND');
  await rename(offline, original);

  let begin!: () => void;
  let allowPublish!: () => void;
  const staging = new Promise<void>(resolve => { begin = resolve; });
  const gate = new Promise<void>(resolve => { allowPublish = resolve; });
  const prepare = AttachmentStorage.prototype.prepareBytes;
  const hook = t.mock.method(AttachmentStorage.prototype, 'prepareBytes', async function (
    this: AttachmentStorage, id: string, bytes: Buffer,
  ) {
    const file = await prepare.call(this, id, bytes);
    if (id === queued.id + '.thumbnail') {
      begin();
      await gate;
    }
    return file;
  });
  try {
    // Model the lease expiration after an unattended restart without sleeping 30 seconds.
    await db.pool.query("UPDATE issue_attachments SET thumbnail_attempt_at='-infinity' WHERE id=$1", [queued.id]);
    await Promise.race([staging, setTimeout(5000, undefined, {ref: false}).then(() => { throw Error('thumbnail did not resume'); })]);
    await response(await request(admin, queued.path, 'DELETE'), 204);
  } finally {
    allowPublish();
  }
  await eventually(async () => (await readdir(storage)).length === 0);
  assert.equal(hook.mock.callCount(), 1);
  await rejected(await get(admin, queued.path + '/thumbnail'), 404, 'NOT_FOUND');
});

test('media previews document bearer access and enforce token revocation', async (t) => {
  const {base, viewer, request, upload} = await setup(t);
  const file = await upload('Секция №2', 'сверка.txt', 'text/plain');
  const {secret, id} = await response<{secret: string; id: string}>(await request(viewer, '/profile/tokens', 'POST', {
    name: 'Чтение актов', scopes: ['read'],
  }), 201);
  const bearer = {authorization: 'Bearer ' + secret};
  const read = await fetch(base + file.path + '/preview', {headers: bearer});
  assert.equal(read.status, 200);
  assert.equal(await read.text(), 'Секция №2');
  await response(await request(viewer, '/profile/tokens/' + id, 'DELETE'), 204);
  await rejected(await fetch(base + file.path + '/preview', {headers: bearer}), 401, 'UNAUTHENTICATED');
  const openApi = await response<{paths: Record<string, {
    get: {responses: Record<string, unknown>; 'x-permission': string; 'x-token-scopes': string[]}
  }> }>(await fetch(base + '/openapi.json'), 200);
  const preview = openApi.paths['/issues/{issueKey}/attachments/{attachmentId}/preview']!.get;
  const thumbnail = openApi.paths['/issues/{issueKey}/attachments/{attachmentId}/thumbnail']!.get;
  assert.equal(preview['x-permission'], 'issue.view');
  assert.ok(preview['x-token-scopes'].includes('read'));
  assert.ok(preview.responses['206']);
  assert.ok(preview.responses['416']);
  assert.equal(thumbnail['x-permission'], 'issue.view');
  assert.ok(thumbnail['x-token-scopes'].includes('read'));
});
