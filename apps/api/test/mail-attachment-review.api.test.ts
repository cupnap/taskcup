import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fromBuffer } from 'yauzl';
import { defaultMailPreferences, type IssueAttachment, type MailHandlerLog } from '@taskcup/shared';
import { eventually, mailFixture, pollInbox } from './fixtures/mail-test';
import { issueFixture, response } from './issues-fixture';
import { createGreenmailAccount, greenmailHost, greenmailImapPort, readMailbox, withMailbox } from './fixtures/greenmail';

for (const disabled of [true, false]) test('REVIEW inbound mail preserves issue with ' + (disabled ? 'attachments disabled' : 'an oversized file'), async t => {
  const previousAllowlist = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = greenmailHost;
  t.after(() => { if (previousAllowlist === undefined) delete process.env.OUTBOUND_ALLOWLIST; else process.env.OUTBOUND_ALLOWLIST = previousAllowlist; });
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const box = await createGreenmailAccount();
  const path = '/projects/' + f.main.id + '/mail/handlers';
  const {rows: [bot]} = await f.db.pool.query<{id: string}>("INSERT INTO users(name,email,service_account) VALUES('Почта','bot@example.test',true) RETURNING id");
  await f.db.pool.query("UPDATE users SET language='ru' WHERE id=$1", [bot!.id]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')", [f.main.id, bot!.id]);
  const options = await response<{types: {id: string}[]}>(await f.request(f.admin, path + '/options'), 200);
  const handler = await response<{id: string}>(await f.request(f.admin, path, 'POST', {
    host: greenmailHost, port: greenmailImapPort, address: box.email, username: box.login, password: box.password,
    enabled: true, createIssue: true, commentOnReply: true, issueTypeId: options.types[0]!.id,
    serviceAccountId: bot!.id, unknownSender: 'serviceAccount', senderLimitPerHour: 10}), 201);
  const settings = await response<Record<string, unknown>>(await f.request(f.admin, '/admin/attachments'), 200);
  await response(await f.request(f.admin, '/admin/attachments', 'PUT', {...settings, enabled: !disabled, maxBytes: disabled ? settings.maxBytes : 12}), 200);
  const gif = Buffer.from('R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs=', 'base64');
  const mime = (sender: string, body: string, extra: string[] = []) => Buffer.from([
    'From: <' + sender + '>', 'To: <' + box.email + '>', 'Subject: Заявка с логотипом в подписи',
    'Message-ID: <' + randomUUID() + '@fixtures.example.test>', 'MIME-Version: 1.0', ...extra,
    'Content-Type: multipart/mixed; boundary="b"', '', '--b', 'Content-Type: text/plain; charset=utf-8', '', body.replaceAll('\n', '\r\n'),
    '--b', 'Content-Type: image/gif', 'Content-Disposition: attachment; filename="logo.gif"', 'Content-Transfer-Encoding: base64', '',
    gif.toString('base64'),
    ...(!disabled ? [
      '--b', 'Content-Type: text/plain', 'Content-Disposition: attachment; filename="note.txt"', '', 'OK',
      '--b', 'Content-Type: text/plain', "Content-Disposition: attachment; filename*=UTF-8''%E2%80%AE", '', 'OK',
    ] : []),
    '--b--', ''].join('\r\n'));
  async function submit(message: Buffer, outcome: string) {
    await withMailbox(box, async imap => { assert.ok(await imap.append('INBOX', message)); });
    await pollInbox(f.db.pool, handler.id);
    return eventually(async () => {
      const {items} = await response<{items: MailHandlerLog[]}>(await f.request(f.admin, path + '/' + handler.id + '/log'), 200);
      const processed = items.find(row => row.code === outcome);
      if (processed && items.filter(row => row.code === warning).length >= (outcome === 'MAIL_COMMENTED' ? 2 : 1))
        return processed;
    }, 'Expected ' + outcome + ' and ' + warning, 20000);
  }
  const warning = disabled ? 'MAIL_ATTACHMENTS_DISABLED' : 'MAIL_ATTACHMENT_TOO_LARGE';
  const note = disabled ? /вложения отключены.*logo\.gif/i : /размер.*logo\.gif/i;
  const detail = disabled ? '\n' + ('Требуется сверить количество паллет на складе.\n'.repeat(500)).slice(0, 19_960) : '';
  await submit(mime('supplier@example.test', 'Прошу принять заявку.' + detail), 'MAIL_CREATED');
  const {rows} = await f.db.pool.query<{id: string; description: string}>('SELECT id,description FROM issues');
  assert.equal(rows.length, 1);
  const issue = rows[0]!;
  assert.match(issue.description, /Прошу принять заявку/);
  assert.match(issue.description, note);
  if (disabled) assert.match(issue.description, /Описание сокращено\./);

  await f.db.pool.query("UPDATE users SET password_hash='test-identity',language='ru' WHERE id=$1", [f.member.id]);
  const {rows: [person]} = await f.db.pool.query<{email: string}>(
    'INSERT INTO mail_verified_addresses(user_id,email,verified_at) SELECT id,email,now() FROM users WHERE id=$1 RETURNING email',
    [f.member.id],
  );
  const {rows: [delivery]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO mail_delivery(user_id,issue_id,state,completed_at) VALUES($1,$2,'sent',now()) RETURNING id",
    [f.member.id, issue.id],
  );
  await submit(mime(person!.email, 'Подтверждаю приёмку.' + detail, ['In-Reply-To: <taskcup.' + delivery!.id + '@taskcup.invalid>']), 'MAIL_COMMENTED');
  const {rows: [comment]} = await f.db.pool.query<{body: string}>('SELECT body FROM issue_comments WHERE issue_id=$1', [issue.id]);
  assert.match(comment!.body, /Подтверждаю приёмку/);
  assert.match(comment!.body, note);
  if (disabled) assert.match(comment!.body, /Комментарий сокращён\./);
  const {rows: files} = await f.db.pool.query<{name: string}>('SELECT name FROM issue_attachments ORDER BY name');
  assert.deepEqual(files.map(file => file.name), disabled ? [] : ['attachment-3', 'attachment-3', 'note.txt', 'note.txt']);
});

test('REVIEW download-all while another user deletes a later attachment', async t => {
  const storage = await mkdtemp(join(tmpdir(), 'demo-review-zip-'));
  const previous = process.env.ATTACHMENTS_DIR;
  process.env.ATTACHMENTS_DIR = storage;
  const f = await issueFixture(t);
  t.after(async () => { if (previous === undefined) delete process.env.ATTACHMENTS_DIR; else process.env.ATTACHMENTS_DIR = previous; await rm(storage, {recursive: true, force: true}); });
  const issue = await response<{key: string}>(await f.request(f.member, f.list, 'POST', {title: 'Архив'}), 201);
  const prefix = '/issues/' + issue.key + '/attachments';
  const saved: IssueAttachment[] = [];
  for (let i = 0; i < 3; i++) {
    const form = new FormData();
    form.append('file', new Blob([Uint8Array.from(randomBytes(8 * 1024 * 1024))]), 'part-' + i + '.bin');
    saved.push(await response<IssueAttachment>(await fetch(f.base + prefix, {method: 'POST', headers: {cookie: f.member.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1'}, body: form}), 201));
    await delay(20);
  }
  const res = await fetch(f.base + prefix + '/download-all', {headers: {cookie: f.viewer.cookie}});
  t.diagnostic('status ' + res.status);
  const reader = res.body!.getReader();
  const first = await reader.read();
  assert.ok(first.value);
  const bytes = [Buffer.from(first.value)];
  const del = await f.request(f.member, prefix + '/' + saved[0]!.id, 'DELETE');
  t.diagnostic('delete oldest ' + del.status);
  await delay(2500);
  for (;;) { const chunk = await reader.read(); if (chunk.done) break; bytes.push(Buffer.from(chunk.value)); }
  const entries = await new Promise<Map<string, string>>((resolve, reject) =>
    fromBuffer(Buffer.concat(bytes), {lazyEntries: true}, (error, zip) => {
      if (error) return reject(error);
      const data = new Map<string, string>();
      zip.on('error', reject);
      zip.on('end', () => resolve(data));
      zip.on('entry', entry => {
        if (entry.fileName !== 'ПРОПУЩЕНО.txt') {
          data.set(entry.fileName, '');
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (failure, stream) => {
          if (failure) return reject(failure);
          const chunks: Buffer[] = [];
          stream.on('error', reject);
          stream.on('data', chunk => chunks.push(chunk as Buffer));
          stream.on('end', () => {
            data.set(entry.fileName, Buffer.concat(chunks).toString());
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    }));
  assert.deepEqual([...entries.keys()], ['part-2.bin', 'part-1.bin', 'ПРОПУЩЕНО.txt']);
  assert.match(entries.get('ПРОПУЩЕНО.txt')!, /part-0\.bin/);
});

test('REVIEW mail lists added and removed filenames only while the issue is visible', async t => {
  const f = await mailFixture(t);
  const recipient = await f.recipient(f.member, {...defaultMailPreferences, timing: 'immediate'});
  await f.db.pool.query("UPDATE users SET language='ru' WHERE id=$1", [f.member.id]);
  await f.configureSmtp();
  const issue = await f.issue('Передать ведомость подрядчику');
  await eventually(async () => (await readMailbox(recipient))[0], 'Initial mail was not sent');
  const path = '/issues/' + issue.key + '/attachments';
  async function upload(name: string) {
    const form = new FormData();
    form.append('file', new Blob(['Расписание на декабрь']), name);
    return response<IssueAttachment>(await fetch(f.base + path, {method: 'POST', headers: {
      cookie: f.admin.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1',
    }, body: form}), 201);
  }
  const name = 'Дежурства & заявки.txt';
  const uploaded = await upload(name);
  const addition = await eventually(async () => (await readMailbox(recipient))[1], 'Attachment addition mail was not sent');
  assert.ok(addition.text?.includes('Добавлены вложения: ' + name), addition.text);
  assert.ok(String(addition.html).includes('Дежурства &amp; заявки.txt'));
  await response(await f.request(f.admin, path + '/' + uploaded.id, 'DELETE'), 204);
  const deletion = await eventually(async () => (await readMailbox(recipient))[2], 'Attachment deletion mail was not sent');
  assert.ok(deletion.text?.includes('Удалены вложения: ' + name), deletion.text);

  await f.db.pool.query("UPDATE mail_preferences SET timing='grouped' WHERE user_id=$1", [f.member.id]);
  const confidential = 'Скрытое расписание.txt';
  await upload(confidential);
  const pending = await eventually(async () => (await f.queue(issue.id)).find(row => row.state === 'queued'),
    'Attachment was not queued before the permission change');
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels',
    'POST', {name: 'Руководители', principals: ['role:admin']}), 201);
  await response(await f.request(f.admin, '/issues/' + issue.key + '/security', 'PUT', {levelId: level.id}), 204);
  await f.db.pool.query('UPDATE mail_delivery SET available_at=clock_timestamp() WHERE id=$1', [pending.id]);
  await eventually(async () => (await f.queue(issue.id)).some(row => row.id === pending.id && row.state !== 'queued' &&
    row.state !== 'sending') || undefined, 'Queued delivery did not finish');
  assert.ok((await readMailbox(recipient)).every(item => !item.text?.includes(confidential)));
});
