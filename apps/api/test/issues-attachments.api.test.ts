import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { fromBuffer, type ZipFile as OpenZip } from 'yauzl';
import { ZipFile } from 'yazl';
import { createServer, request as httpRequest } from 'node:http';
import { ApiError, ApiFilter } from '../src/core';
import { Logger } from '@nestjs/common';
import type { IssueHistory, Page, WebhookPayload } from '@taskcup/shared';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { IssueTrashRetention } from '../src/modules/issue-ops/trash-retention';
import { issueFixture, rejected, response, type IssueTestUser } from './issues-fixture';

type Attachment = {
  id: string;
  issueId: string;
  name: string;
  contentType: string;
  size: number;
  preview: boolean;
  createdAt: string;
  author: {id: string; name: string};
};
type AttachmentPage = {items: Attachment[]; nextCursor: string | null};

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWZ8AAAAASUVORK5CYII=',
  'base64',
);
const filename = '<img src=x onerror=alert(1)>-акт приёмки.png';

async function setup(t: TestContext, maxBytes?: number) {
  const storage = await mkdtemp(join(tmpdir(), 'taskcup-attachments-test-'));
  const previousDir = process.env.ATTACHMENTS_DIR;
  const previousLimit = process.env.ATTACHMENTS_MAX_BYTES;
  process.env.ATTACHMENTS_DIR = storage;
  if (maxBytes === undefined) delete process.env.ATTACHMENTS_MAX_BYTES;
  else process.env.ATTACHMENTS_MAX_BYTES = String(maxBytes);
  const fixture = await issueFixture(t);
  t.after(async () => {
    if (previousDir === undefined) delete process.env.ATTACHMENTS_DIR;
    else process.env.ATTACHMENTS_DIR = previousDir;
    if (previousLimit === undefined) delete process.env.ATTACHMENTS_MAX_BYTES;
    else process.env.ATTACHMENTS_MAX_BYTES = previousLimit;
    await rm(storage, {recursive: true, force: true});
  });
  const issue = await response<{id: string; key: string}>(await fixture.request(
    fixture.member, fixture.list, 'POST', {title: 'Приложить акт приёмки к поставке'},
  ), 201);
  const url = '/issues/' + issue.key + '/attachments';
  function post(person: IssueTestUser, body: FormData | string, contentType?: string) {
    return fetch(fixture.base + url, {
      method: 'POST',
      headers: {
        cookie: person.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1',
        ...(contentType ? {'content-type': contentType} : {}),
      },
      body,
    });
  }
  function upload(person: IssueTestUser, data: Uint8Array | string, name: string, type: string, field = 'file') {
    const form = new FormData();
    const part = typeof data === 'string' ? data : Uint8Array.from(data);
    form.append(field, new Blob([part], {type}), name);
    return post(person, form);
  }
  return {...fixture, storage, issue, url, post, upload};
}

test('six direct SQL writers preserve attachment counts on shared issues', async t => {
  const {db, issue, list, member, request} = await setup(t);
  const second = await response<{id: string}>(await request(member, list, 'POST', {title: 'Сверить накладную'}), 201);
  const issueIds = [issue.id, second.id];
  const writers = 6;
  const rounds = 24;
  const insert = `INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview)
    SELECT gen_random_uuid(),issue_id,$2,'Акт приёмки '||$3||'.pdf','application/pdf',128,false
    FROM unnest($1::uuid[]) issue_id`;
  const invalidWriter = await db.pool.connect();
  try {
    await invalidWriter.query('BEGIN');
    await assert.rejects(invalidWriter.query(insert, [[issue.id, randomUUID()], member.id, 'ошибка']), {
      code: '23503', constraint: 'issue_attachments_issue_id_fkey',
    });
  } finally {
    await invalidWriter.query('ROLLBACK').finally(() => invalidWriter.release());
  }
  const inserted = await Promise.allSettled(Array.from({length: writers}, async (_, writer) => {
    for (let round = 0; round < rounds; round++) {
      const position = (writer + round) % issueIds.length;
      const targets = round % 2 ? [issueIds[position]!, issueIds[1 - position]!] : [issueIds[position]!];
      await db.pool.query(insert, [targets, member.id, String(writer)]);
    }
  }));
  const errors = inserted.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : []);
  assert.deepEqual(errors, [], 'each writer commits every batch');

  const counts = await db.pool.query<{number: number; attachment_count: number; actual: number}>(`
    SELECT i.number,i.attachment_count,count(a.id)::int AS actual FROM issues i
    JOIN issue_attachments a ON a.issue_id=i.id
    WHERE i.id=ANY($1::uuid[]) GROUP BY i.id ORDER BY i.number`, [issueIds]);
  const expected = writers * rounds * 3 / 4;
  assert.deepEqual(counts.rows, [
    {number: 1, attachment_count: expected, actual: expected},
    {number: 2, attachment_count: expected, actual: expected},
  ]);
  const card = await response<{extensions: {attachments: number}}>(await request(member, '/issues/' + issue.key), 200);
  assert.equal(card.extensions.attachments, expected);
});

test('attachments verify magic bytes, preserve Cyrillic and script-like filename as text, and serve only raster images inline', async (t) => {
  const {member, viewer, request, upload, issue, url} = await setup(t);
  const image = await response<Attachment>(await upload(
    member, png, 'контрольный снимок', 'application/octet-stream',
  ), 201);
  assert.equal(image.preview, true);
  assert.equal(image.contentType, 'image/png');
  assert.equal(image.size, png.length);
  assert.equal(image.author.id, member.id);
  assert.equal(image.issueId, issue.id);
  assert.ok(Date.parse(image.createdAt));
  const preview = await request(viewer, url + '/' + image.id);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'image/png');
  assert.match(preview.headers.get('content-disposition') ?? '', /^inline;/);
  assert.equal(preview.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);

  const markup = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>';
  const spoof = await response<Attachment>(await upload(member, markup, filename, 'image/png'), 201);
  assert.equal(spoof.name, filename);
  assert.equal(spoof.preview, false);
  assert.equal(spoof.contentType, 'application/octet-stream');
  const download = await request(viewer, url + '/' + spoof.id);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'application/octet-stream');
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
  const disposition = download.headers.get('content-disposition') ?? '';
  assert.match(disposition, /^attachment;/);
  assert.ok(!disposition.includes('<'));
  assert.equal(decodeURIComponent(disposition.split("filename*=UTF-8''")[1] ?? ''), filename);
  assert.equal(await download.text(), markup);
  const first = await response<AttachmentPage>(await request(viewer, url + '?limit=1'), 200);
  assert.equal(first.items[0]?.name, filename);
  assert.ok(first.nextCursor);
  const second = await response<AttachmentPage>(await request(viewer, url + '?limit=1&cursor=' + first.nextCursor), 200);
  assert.equal(second.items[0]?.id, image.id);
  assert.equal(second.nextCursor, null);
});

test('attachments enforce configured upload size, reject malformed multipart and leave no partial entries', async (t) => {
  const {member, upload, post, request, url, storage} = await setup(t, 1024);
  const bytes = new Uint8Array(1024).fill(0x31);
  const uploaded = await response<Attachment>(await upload(member, bytes, 'отчёт.bin', 'application/octet-stream'), 201);
  assert.equal(uploaded.size, 1024);
  await rejected(await upload(member, new Uint8Array(1025), 'превышение.bin', 'application/octet-stream'), 413, 'PAYLOAD_TOO_LARGE');
  await rejected(await upload(member, 'пусто', 'extra.txt', 'text/plain', 'extra'), 400, 'INVALID_INPUT');
  await rejected(await post(member, '--неполная-форма', 'multipart/form-data; boundary=taskcup-boundary'), 400, 'INVALID_INPUT');
  await rejected(await post(member, '{}', 'application/json'), 400, 'INVALID_INPUT');
  const multiple = new FormData();
  multiple.append('file', new Blob([bytes]), 'первый.bin');
  multiple.append('file', new Blob([bytes]), 'второй.bin');
  await rejected(await post(member, multiple), 400, 'INVALID_INPUT');
  const files = await response<AttachmentPage>(await request(member, url), 200);
  assert.deepEqual(files.items.map((item) => item.id), [uploaded.id]);
  assert.deepEqual(await readdir(storage), [uploaded.id + '.sealed']);
});

test('attachments allow viewer reads and member writes, deny outsiders and validate attachment route inputs', async (t) => {
  const {admin, member, viewer, outsider, upload, request, url, list} = await setup(t);
  await rejected(await upload(viewer, png, 'снимок.png', 'image/png'), 403, 'FORBIDDEN');
  await rejected(await upload(outsider, png, 'снимок.png', 'image/png'), 404, 'NOT_FOUND');
  const uploaded = await response<Attachment>(await upload(member, png, 'фото.png', 'image/png'), 201);
  const target = url + '/' + uploaded.id;
  const visible = await response<AttachmentPage>(await request(viewer, url), 200);
  assert.deepEqual(visible.items, [uploaded]);
  assert.equal((await request(viewer, target)).status, 200);
  for (const path of [url, target]) await rejected(await request(outsider, path), 404, 'NOT_FOUND');
  await rejected(await request(viewer, target, 'DELETE'), 403, 'FORBIDDEN');
  await rejected(await request(outsider, target, 'DELETE'), 404, 'NOT_FOUND');
  await rejected(await request(member, url + '/not-a-uuid'), 400, 'INVALID_INPUT');
  await rejected(await request(member, url + '/' + randomUUID()), 404, 'NOT_FOUND');
  await rejected(await request(member, url + '?limit=больше'), 400, 'INVALID_INPUT');
  await rejected(await request(member, '/issues/SHIP-999/attachments'), 404, 'NOT_FOUND');
  const other = await response<{key: string}>(await request(member, list, 'POST', {title:'Сверить накладные'}), 201);
  await rejected(await request(member, '/issues/' + other.key + '/attachments/' + uploaded.id), 404, 'NOT_FOUND');
  await response(await request(admin, target, 'DELETE'), 204);
  await rejected(await request(viewer, target), 404, 'NOT_FOUND');
});

async function awaitStorageEmpty(path: string) {
  const deadline = performance.now() + 5000;
  while ((await readdir(path)).length && performance.now() < deadline) await setTimeout(35);
  assert.deepEqual(await readdir(path), []);
}

test('attachments record additions and removals and purge stored bytes after trash retention', async (t) => {
  const {app, db, issue, member, admin, request, upload, url, storage} = await setup(t);
  const first = await response<Attachment>(await upload(member, png, 'до сверки.png', 'image/png'), 201);
  const history = '/issues/' + issue.key + '/history';
  await db.pool.query("UPDATE issue_attachments SET name='итоговый снимок.png' WHERE id=$1", [first.id]);
  const renamed = await response<Page<IssueHistory>>(await request(member, history), 200);
  assert.equal(renamed.items[0]?.after, 'итоговый снимок.png');
  await response(await request(member, url + '/' + first.id, 'DELETE'), 204);
  const removed = await response<Page<IssueHistory>>(await request(member, history), 200);
  assert.deepEqual(removed.items[0]?.before, {deleted: true});
  await awaitStorageEmpty(storage);
  const {rows: changes} = await db.pool.query(
    `SELECT actor_id,old_value,new_value FROM issue_history
      WHERE issue_id=$1 AND field='attachment' ORDER BY created_at,id`,
    [issue.id],
  );
  assert.deepEqual(changes.map(({actor_id, old_value, new_value}) => [
    actor_id, old_value?.id ?? null, new_value?.id ?? null,
  ]), [[member.id, null, first.id], [member.id, first.id, null]]);
  const retained = await response<Attachment>(await upload(member, png, 'после сверки.png', 'image/png'), 201);
  const detail = '/issues/' + issue.key;
  await response(await request(admin, detail, 'DELETE'), 204);
  await rejected(await request(member, url), 404, 'NOT_FOUND');
  const retention = app.get(IssueTrashRetention);
  assert.equal(await retention.purge(),0);
  assert.deepEqual(await readdir(storage), [retained.id + '.sealed']);
  await response(await request(admin, detail + '/restore-trash', 'POST'), 204);
  const download = await request(member, url + '/' + retained.id);
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);
  await response(await request(member, detail + '/comments','POST',{body:'Прикладываю акт приёмки'}),201);
  await response(await request(admin, detail, 'DELETE'), 204);
  await db.pool.query("UPDATE issues SET deleted_at=now()-interval '59 days' WHERE id=$1",[issue.id]);
  assert.equal(await retention.purge(),0);
  await db.pool.query("UPDATE issues SET deleted_at=now()-interval '61 days' WHERE id=$1",[issue.id]);
  const writer = await db.pool.connect();
  try {
    await writer.query('BEGIN');
    await writer.query('SELECT id FROM issues WHERE id=$1 FOR KEY SHARE',[issue.id]);
    assert.equal(await retention.purge(),0,'an issue in use waits for the next pass');
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
  const deadline = performance.now() + 5000;
  let purged = await retention.purge();
  while (!purged && performance.now() < deadline) {
    await setTimeout(35);
    purged = await retention.purge();
  }
  assert.equal(purged,1);
  await awaitStorageEmpty(storage);
  for (const table of ['issue_history','issue_comments','issue_attachments','query_documents'])
    assert.equal((await db.pool.query(`SELECT * FROM ${table} WHERE issue_id=$1`,[issue.id])).rowCount,0,table);
  assert.equal((await db.pool.query('SELECT id FROM issues WHERE id=$1',[issue.id])).rowCount,0);
  await rejected(await request(admin, detail + '/restore-trash', 'POST'),404,'NOT_FOUND');
});

test('permanent deletion requires confirmation, removes trash and files and records the administrator', async t => {
  const {db,issue,admin,member,outsider,request,upload,storage} = await setup(t);
  await response<Attachment>(await upload(member,png,'договор.png','image/png'),201);
  const path = '/issues/' + issue.key;
  await response(await request(admin,path,'DELETE'),204);
  const purge = path + '/purge-trash';
  await rejected(await request(outsider,purge,'POST',{confirm:true}),404,'NOT_FOUND');
  await rejected(await request(member,purge,'POST',{confirm:true}),404,'NOT_FOUND');
  await rejected(await request(admin,purge,'POST',{confirm:false}),400,'INVALID_INPUT');
  await response(await request(admin,purge,'POST',{confirm:true}),204);
  await rejected(await request(admin,purge,'POST',{confirm:true}),404,'NOT_FOUND');
  await awaitStorageEmpty(storage);
  assert.equal((await db.pool.query('SELECT id FROM issues WHERE id=$1',[issue.id])).rowCount,0);
  const {rows} = await db.pool.query(
    'SELECT actor_id,action FROM audit_entries WHERE object_id=$1 ORDER BY at',[issue.id],
  );
  assert.deepEqual(rows,[
    {actor_id:admin.id,action:'issue.delete'},
    {actor_id:admin.id,action:'issue-ops.trash.purge'},
  ]);
});

test('a restore racing permanent deletion leaves either a live attachment or a purged work item', async t => {
  const {db,issue,admin,member,viewer,request,upload,storage} = await setup(t);
  const file = await response<Attachment>(await upload(member,png,'накладная.png','image/png'),201);
  const path = '/issues/' + issue.key;
  await response(await request(admin,path,'DELETE'),204);
  const [restore,purge] = await Promise.all([
    request(admin,path+'/restore-trash','POST'),
    request(admin,path+'/purge-trash','POST',{confirm:true}),
  ]);
  assert.deepEqual([restore.status,purge.status].sort(),[204,404]);
  if (restore.ok) {
    const attachment = await request(viewer,path+'/attachments/'+file.id);
    assert.equal(attachment.status,200);
    assert.deepEqual(Buffer.from(await attachment.arrayBuffer()),png);
  } else {
    await awaitStorageEmpty(storage);
    assert.equal((await db.pool.query('SELECT id FROM issues WHERE id=$1',[issue.id])).rowCount,0);
  }
});

test('interrupted multipart upload returns a client error without logging an API error', async (t) => {
  const filter = t.mock.method(ApiFilter.prototype, 'catch');
  const {base, url, member, request, storage} = await setup(t);
  const logger = t.mock.method(Logger, 'error', () => {});
  const body = '--cut\r\nContent-Disposition: form-data; name="file"; filename="route.txt"\r\n\r\nСклад ';
  const status = await new Promise<number>((resolve, reject) => {
    const upload = httpRequest(base + url, {
      method: 'POST',
      headers: {cookie: member.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1',
        'content-type': 'multipart/form-data; boundary=cut', 'content-length': Buffer.byteLength(body) + 100},
    }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    upload.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNRESET') resolve(499);
      else reject(error);
    });
    upload.write(body, () => { void setTimeout(150).then(() => upload.socket?.end()); });
    upload.setTimeout(2000, () => upload.destroy(new Error('Upload was not closed')));
  });
  assert.ok(status >= 400 && status < 500, 'client status for a broken upload');
  for (let attempts = 0; attempts < 20 && !filter.mock.callCount(); attempts++) await setTimeout(20);
  assert.equal(filter.mock.callCount(), 1, 'the upload error reaches the API error filter');
  const error = filter.mock.calls[0]?.arguments[0];
  assert.ok(error instanceof ApiError);
  assert.equal(error.getStatus(), 499);
  assert.equal(logger.mock.callCount(), 0);
  assert.deepEqual(await response(await request(member, url), 200), {items: [], nextCursor: null});
  assert.deepEqual(await readdir(storage), []);
});

test('attachment administration updates upload limits and keeps existing files readable after disabling uploads', async (t) => {
  const {admin, member, viewer, db, request, upload, url} = await setup(t);
  await db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [admin.id]);
  const settings = '/admin/attachments';
  await rejected(await request(member, settings), 403, 'FORBIDDEN');
  const initial = await response<{enabled: boolean; maxBytes: number; thumbnails: boolean; zipEnabled: boolean}>(
    await request(admin, settings), 200,
  );
  assert.equal(initial.enabled, true);
  assert.equal(initial.maxBytes, 25 * 1024 * 1024);
  const update = {enabled: true, maxBytes: 7, thumbnails: true, zipEnabled: true};
  await rejected(await request(admin, settings, 'PUT', {...update, maxBytes: 'гигабайт'}), 400, 'INVALID_INPUT');
  await rejected(await request(admin, settings + '?garbage=1', 'PUT', update), 400, 'INVALID_INPUT');
  await response(await request(admin, settings, 'PUT', update), 200);
  await rejected(await upload(member, '12345678', 'накладная.txt', 'text/plain'), 413, 'PAYLOAD_TOO_LARGE');
  await rejected(await upload(member, 'склад', 'а.txt', 'text/plain'), 413, 'PAYLOAD_TOO_LARGE');
  const original = await response<Attachment>(await upload(member, 'цех', 'цех.txt', 'text/plain'), 201);
  await response(await request(admin, settings, 'PUT', {...update, enabled: false}), 200);
  await rejected(await upload(member, 'цех', 'цех.txt', 'text/plain'), 403, 'ATTACHMENTS_DISABLED');
  assert.equal(await (await request(viewer, url + '/' + original.id)).text(), 'цех');
  const {rows} = await db.pool.query(
    "SELECT method,route FROM audit_entries WHERE action='issue.attachments.manage' ORDER BY at",
  );
  assert.deepEqual(rows, [{method: 'PUT', route: settings}, {method: 'PUT', route: settings}]);
});

test('attachments persist authenticated ciphertext and support downloading a byte range', async (t) => {
  const {member, viewer, request, upload, base, storage, url} = await setup(t);
  const content = Buffer.from('Склад 17: резервный экземпляр инвентаризации.');
  const attachment = await response<Attachment>(
    await upload(member, content, 'инвентаризация.txt', 'text/plain'), 201,
  );
  const paths = await readdir(storage);
  assert.equal(paths.length, 1);
  const atRest = await readFile(join(storage, paths[0]!));
  assert.equal(atRest.includes(content), false);
  assert.equal(await (await request(viewer, url + '/' + attachment.id)).text(), content.toString());
  const headers = {cookie: viewer.cookie, range: 'bytes=0-9'};
  const partial = await fetch(base + url + '/' + attachment.id, {headers});
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), 'bytes 0-9/' + content.length);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), content.subarray(0, 10));
  const outside = await fetch(base + url + '/' + attachment.id, {headers: {...headers, range: 'bytes=1000-1100'}});
  assert.equal(outside.status, 416);
  atRest[atRest.length - 1] = atRest[atRest.length - 1]! ^ 1;
  await writeFile(join(storage, paths[0]!), atRest);
  const corrupt = await fetch(base + url + '/' + attachment.id, {headers});
  assert.match(corrupt.headers.get('content-type') ?? '', /^application\/json/);
  await rejected(corrupt, 503, 'ATTACHMENT_UNAVAILABLE');
});

test('ZIP download streams every page and safely names duplicates, and REST expands archive metadata (developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-attachments)', async (t) => {
  const {admin, db, member, viewer, outsider, request, upload, url} = await setup(t);
  await db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [admin.id]);
  const source = new ZipFile();
  source.addBuffer(Buffer.from('Второй резервный маршрут'), 'маршруты/резерв.txt');
  source.addEmptyDirectory('заявки');
  source.end();
  const archive = await response<Attachment>(await upload(
    member, await buffer(source.outputStream), 'приёмка.zip', 'application/zip',
  ), 201);
  const bad = await response<Attachment>(await upload(
    member, Buffer.from('504b0304616263', 'hex'), 'битый.zip', 'application/zip',
  ), 201);
  const attachmentPath = url + '/' + archive.id;
  const entryPath = attachmentPath + '/expand';
  const contents = await response<{entries: {name: string; size: number; directory: boolean}[]; totalEntryCount: number}>(
    await request(viewer, entryPath + '/raw'), 200,
  );
  assert.equal(contents.totalEntryCount, 2);
  assert.deepEqual(contents.entries.map(({name, size, directory}) => ({name, size, directory})), [
    {name: 'маршруты/резерв.txt', size: Buffer.byteLength('Второй резервный маршрут'), directory: false},
    {name: 'заявки/', size: 0, directory: true},
  ]);
  const human = await response<{attachment: Attachment}>(await request(viewer, entryPath + '/human'), 200);
  assert.deepEqual(human.attachment, archive);
  await rejected(await request(outsider, entryPath + '/human'), 404, 'NOT_FOUND');
  await rejected(await request(viewer, url + '/bad-id/expand/raw'), 400, 'INVALID_INPUT');
  await rejected(await request(viewer, url + '/' + bad.id + '/expand/raw'), 400, 'INVALID_ARCHIVE');
  assert.deepEqual(await response(await request(viewer, attachmentPath + '/meta'), 200), archive);

  for (let index = 0; index < 101; index++) {
    const name = index < 2 ? 'накладная.txt' : 'накладная ' + index + '.txt';
    await response(await upload(member, 'Груз №' + index, name, 'text/plain'), 201);
  }
  const bundle = await request(viewer, url + '/download-all');
  assert.equal(bundle.status, 200);
  assert.equal(bundle.headers.get('content-type'), 'application/zip');
  assert.equal(bundle.headers.get('content-length'), null);
  const bytes = Buffer.from(await bundle.arrayBuffer());
  const zip = await new Promise<OpenZip>((resolve, reject) => {
    fromBuffer(bytes, {strictFileNames: true}, (error, value) => error ? reject(error) : resolve(value));
  });
  const names = await new Promise<string[]>((resolve, reject) => {
    const names: string[] = [];
    zip.on('entry', entry => names.push(entry.fileName));
    zip.on('end', () => resolve(names));
    zip.on('error', reject);
  });
  assert.equal(names.length, 103);
  assert.equal(new Set(names).size, 103);
  assert.ok(names.includes('накладная.txt'));
  assert.ok(names.includes('накладная (2).txt'));
  const sorted = await response<AttachmentPage>(await request(viewer, url + '?sort=name&limit=1'), 200);
  assert.ok(sorted.nextCursor);
  await rejected(await request(viewer, url + '?sort=wrong'), 400, 'INVALID_INPUT');
  await rejected(await request(outsider, url + '/download-all'), 404, 'NOT_FOUND');
  await response(await request(admin, '/admin/attachments', 'PUT', {
    enabled: true, maxBytes: 1024, thumbnails: true, zipEnabled: false,
  }), 200);
  await rejected(await request(viewer, url + '/download-all'), 403, 'ATTACHMENT_ZIP_DISABLED');
  await rejected(await request(viewer, entryPath + '/raw'), 403, 'ATTACHMENT_ZIP_DISABLED');
  await rejected(await request(outsider, entryPath + '/raw'), 404, 'NOT_FOUND');
});

test('TQL attachments filters and sorts visible issues as attachments are added and removed', async (t) => {
  const {admin, member, viewer, outsider, request, upload, issue, list, url} = await setup(t);
  const empty = await response<{id: string}>(
    await request(member, list, 'POST', {title: 'Без документов до конца смены'}), 201,
  );
  const search = async (person: IssueTestUser, q: string) => (await response<{count: number; items: {id: string}[]}>(
    await request(person, '/query/search?' + new URLSearchParams({q})), 200,
  )).items.map(item => item.id);
  const first = await response<Attachment>(await upload(member, 'Реестр', 'акт.txt', 'text/plain'), 201);
  assert.deepEqual(await search(viewer, 'project = SHIP AND attachments IS NOT EMPTY'), [issue.id]);
  assert.deepEqual(await search(viewer, 'project = SHIP AND NOT attachments IS NOT EMPTY'), [empty.id]);
  assert.deepEqual(await search(viewer, 'project = SHIP ORDER BY attachments DESC'), [issue.id, empty.id]);
  assert.deepEqual(await search(outsider, 'attachments IS NOT EMPTY ORDER BY attachments'), []);
  const column = await response<{items: {values: {attachments: number}}[]}>(await request(viewer,
    '/query/search?' + new URLSearchParams({q: 'project = SHIP ORDER BY attachments DESC', columns: 'attachments'})), 200);
  assert.deepEqual(column.items.map(({values}) => values.attachments), [1, 0]);
  await response(await request(admin, url + '/' + first.id, 'DELETE'), 204);
  assert.deepEqual(await search(viewer, 'project = SHIP AND attachments IS NOT EMPTY'), []);
  await rejected(await request(viewer, '/query/search?q=' + encodeURIComponent('attachments ~ "акт"')), 400, 'TQL_INVALID');
});

test('attachment changes publish visible webhook IDs and issue update notifications without file data', async t => {
  const {db, issue, main, admin, member, viewer, request, upload, url} = await setup(t);
  const captured: WebhookPayload[] = [];
  const receiver = createServer((req, res) => {
    void buffer(req).then(bytes => {
      captured.push(JSON.parse(bytes.toString()) as WebhookPayload);
      res.writeHead(204).end();
    }).catch(() => res.destroy());
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  const allowlist = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(async () => {
    if (allowlist === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = allowlist;
    receiver.closeAllConnections();
    await new Promise<void>(resolve => receiver.close(() => resolve()));
  });
  const local = receiver.address();
  assert.ok(local && typeof local === 'object');
  const events = ['issue.attachment.added', 'issue.attachment.deleted'];
  await response(await request(admin, '/projects/' + main.id + '/webhooks', 'POST', {
    name: 'Реестр накладных', url: 'http://127.0.0.1:' + local.port, events,
  }), 201);
  await db.pool.query("UPDATE projects SET notification_rules=jsonb_build_object('updated',ARRAY[$2::text]) WHERE id=$1",
    [main.id, 'user:' + viewer.id]);
  const saved = await response<Attachment>(await upload(
    member, 'конфиденциальный-текст', 'конфиденциальное-имя.txt', 'text/plain',
  ), 201);
  await response(await request(member, url + '/' + saved.id, 'DELETE'), 204);
  const deadline = performance.now() + 5000;
  while (captured.length < events.length && performance.now() < deadline) await setTimeout(25);
  assert.deepEqual(captured.map(({event, actor, objects}) => {
    const item = objects[0];
    assert.equal(item?.kind, 'issue');
    return [event, actor?.id, item.id, item.attachments];
  }), events.map(event => [event, member.id, issue.id, [{id: saved.id}]]));
  assert.doesNotMatch(JSON.stringify(captured), /конфиденциальн/u);
  let notified = false;
  while (!notified && performance.now() < deadline) {
    notified = Boolean((await db.pool.query(`
      SELECT 1 FROM notifications n JOIN notification_changes c ON c.notification_id=n.id
      WHERE n.issue_id=$1 AND n.user_id=$2 AND c.changes @> '[{"kind":"updated","fields":["attachment"]}]'::jsonb`,
    [issue.id, viewer.id])).rowCount);
    if (!notified) await setTimeout(25);
  }
  assert.ok(notified, 'the visible recipient gets an issue update without file data');
});

test('interrupted uploads never spool plaintext attachment data to disk', async t => {
  const {base, url, member, storage} = await setup(t);
  const payload = 'Конфиденциальная накладная в процессе передачи.'.repeat(1600);
  const prefix = '--pause\r\nContent-Disposition: form-data; name="file"; filename="pause.txt"\r\n\r\n';
  const upload = httpRequest(base + url, {
    method: 'POST',
    headers: {cookie: member.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1',
      'content-type': 'multipart/form-data; boundary=pause', 'content-length': Buffer.byteLength(prefix + payload) + 120},
  }, res => res.resume());
  upload.on('error', () => undefined);
  try {
    await new Promise<void>((resolve, reject) => upload.write(prefix + payload, error => error ? reject(error) : resolve()));
    const deadline = performance.now() + 3000;
    const sample = Buffer.from(payload.slice(0, 100));
    let observedStage = false;
    while (!observedStage && performance.now() < deadline) {
      const roots = (await readdir(tmpdir())).filter(name => name.startsWith('taskcup-uploads-'));
      for (const name of roots) {
        const directory = join(tmpdir(), name);
        for (const entry of await readdir(directory)) {
          const bytes = await readFile(join(directory, entry));
          if (bytes.length > sample.length) {
            assert.equal(bytes.includes(sample), false, 'an active upload wrote plaintext to its spool');
            observedStage = true;
          }
        }
      }
      if (!observedStage) await setTimeout(25);
    }
    assert.ok(observedStage, 'a large partial upload reached the encrypted spool');
  } finally {
    upload.destroy();
  }
  assert.deepEqual(await readdir(storage), []);
});

test('adding an attachment runs a catalog rule with the current attachment count', async t => {
  const f=await setup(t);
  const path='/projects/'+f.main.id+'/automation/rules';
  const rule=await response<{id:string}>(await f.request(f.admin,path,'POST',{
    name:'Пересчитать сопроводительные документы',trigger:{kind:'events',events:['issue.attachment.added']},
    steps:[{kind:'condition',condition:{kind:'field',field:'attachments',operator:'greater',value:'0'}},
      {kind:'comment',body:'Сопроводительных документов: {{issue.attachments}}.'}],
  }),201);
  await response(await f.upload(f.member,'передаточный акт','склад.tsv','text/tab-separated-values'),201);
  const deadline=performance.now()+20_000;
  let status:string|undefined;
  do {
    const {rows:[run]}=await f.db.pool.query<{status:string}>(
      'SELECT status FROM automation_runs WHERE rule_id=$1 AND issue_id=$2',[rule.id,f.issue.id]);
    status=run?.status;
    if (status && status!=='queued') break;
    await setTimeout(50);
  } while(performance.now()<deadline);
  assert.equal(status,'success');
  const {rows}=await f.db.pool.query<{body:string}>('SELECT body FROM issue_comments WHERE issue_id=$1',[f.issue.id]);
  assert.deepEqual(rows.map(row=>row.body),['Сопроводительных документов: 1.']);
});
