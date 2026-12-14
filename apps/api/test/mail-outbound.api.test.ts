import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { MailSettings, mailToken } from '../src/modules/mail';
import { composeMime } from '../src/modules/mail/smtp';
import { issueFixture, rejected, response } from './issues-fixture';

test('SMTP is disabled initially, restricted to sysadmins and validates destinations', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const path = '/admin/mail/smtp';
  assert.deepEqual(await response(await f.request(f.admin, path), 200), {settings: null});
  await rejected(await f.request(f.member, path), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, path, 'PUT', {port: 'bad'}), 400, 'INVALID_INPUT');
  const smtp = {
    host: '169.254.169.254', port: 465, security: 'tls', username: 'notifications',
    password: 'сгенерированный-пароль', from: 'notices@example.test',
  };
  await rejected(await f.request(f.admin, path, 'PUT', smtp), 400, 'OUTBOUND_ADDRESS');
  await rejected(await f.request(f.admin, path + '/test', 'POST', {to: 'qa@example.test'}), 409, 'MAIL_DISABLED');
});

test('SMTP settings encrypt the password and audit only configuration metadata', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const previous = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => { if (previous === undefined) delete process.env.OUTBOUND_ALLOWLIST; else process.env.OUTBOUND_ALLOWLIST = previous; });
  const {password, ...smtp} = {
    host: '127.0.0.1', port: 465, security: 'tls', username: 'notifications',
    password: 'сгенерированный-пароль', from: 'notices@example.test',
  };
  const path = '/admin/mail/smtp';
  const expected = {settings: {...smtp, unsubscribeAddress: null, passwordConfigured: true, dkim: null}};
  assert.deepEqual(await response(await f.request(f.admin, path, 'PUT', {...smtp, password}), 200), expected);
  assert.deepEqual(await response(await f.request(f.admin, path, 'PUT', {...smtp, port: 587}), 200),
    {settings: {...expected.settings, port: 587}});
  const {rows} = await f.db.pool.query('SELECT * FROM audit_entries WHERE action=$1', ['mail.admin']);
  assert.equal(rows.length, 2);
  for (const item of [rows, (await f.db.pool.query('SELECT * FROM integration_secrets')).rows])
    assert.ok(!JSON.stringify(item).includes(password));
  await response(await f.request(f.admin, path, 'DELETE'), 204);
  assert.deepEqual(await response(await f.request(f.admin, path), 200), {settings: null});
});

test('Mail profile stores independent preferences and defaults to disabled', async t => {
  const f = await issueFixture(t);
  const path = '/mail/preferences';
  const initial = await response<{enabled: boolean; digest: string; events: Record<string, boolean>}>(
    await f.request(f.member, path), 200,
  );
  assert.equal(initial.enabled, false);
  assert.equal(initial.digest, 'instant');
  assert.equal(initial.events.commented, true);
  const muted = {...initial, enabled: true, digest: 'daily', events: {...initial.events, commented: false}};
  assert.deepEqual(await response(await f.request(f.member, path, 'PUT', muted), 200), muted);
  assert.deepEqual(await response(await f.request(f.member, path), 200), muted);
  assert.deepEqual(await response(await f.request(f.viewer, path), 200), initial);
  const app = await response<{events: Record<string, boolean>}>(await f.request(f.member, '/notifications/preferences'), 200);
  assert.equal(app.events.commented, true);
});

test('Mailbox ownership must be verified by the account before it can author mail', async t => {
  const f = await issueFixture(t);
  const path = '/mail/verification';
  assert.deepEqual(await response(await f.request(f.member, path), 200), {verified: false});
  await rejected(await f.request(f.member, path + '/request', 'POST', {}), 409, 'MAIL_DISABLED');
  await rejected(await f.request(f.member, path + '/confirm', 'POST', {code: 'bad'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, path + '/confirm', 'POST', {code: '00000000'}), 400, 'MAIL_VERIFICATION_CODE');
  await f.db.pool.query(`INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1`, [f.member.id]);
  assert.deepEqual(await response(await f.request(f.member, path), 200), {verified: true});
  assert.deepEqual(await response(await f.request(f.viewer, path), 200), {verified: false});
});

test('One-click unsubscribe authenticates the signed capability and only disables email', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const previous = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => { if (previous === undefined) delete process.env.OUTBOUND_ALLOWLIST; else process.env.OUTBOUND_ALLOWLIST = previous; });
  await response(await f.request(f.admin, '/admin/mail/smtp', 'PUT', {
    host: '127.0.0.1', port: 465, security: 'tls', from: 'notices@example.test',
  }), 200);
  const preferences = await response<{enabled: boolean}>(await f.request(f.member, '/mail/preferences'), 200);
  await response(await f.request(f.member, '/mail/preferences', 'PUT', {...preferences, enabled: true}), 200);
  const key = await f.app.get(MailSettings).signingKey();
  assert.ok(key);
  const good = mailToken(f.member.id, 'unsubscribe', key);
  const forged = mailToken(f.member.id, 'unsubscribe', randomBytes(32).toString('base64url'));
  const base = f.base + '/mail/unsubscribe/';
  const form = () => new URLSearchParams({'List-Unsubscribe': 'One-Click'});
  await rejected(await fetch(base + forged, {method: 'POST', body: form()}), 404, 'NOT_FOUND');
  assert.equal((await response<{enabled: boolean}>(await f.request(f.member, '/mail/preferences'), 200)).enabled, true);
  await response(await fetch(base + good, {method: 'POST', body: form()}), 204);
  const multipart = new FormData();
  multipart.set('List-Unsubscribe', 'One-Click');
  await response(await fetch(base + good, {method: 'POST', body: multipart}), 204);
  assert.equal((await response<{enabled: boolean}>(await f.request(f.member, '/mail/preferences'), 200)).enabled, false);
  const inApp = await response<{events: {commented: boolean}}>(await f.request(f.member, '/notifications/preferences'), 200);
  assert.equal(inApp.events.commented, true);
});

test('RFC 8058 one-click headers are covered by DKIM in the generated MIME', async () => {
  const {privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048, privateKeyEncoding: {type: 'pkcs8', format: 'pem'},
    publicKeyEncoding: {type: 'spki', format: 'pem'}});
  const unsubscribe = 'https://taskcup.example.test/api/mail/unsubscribe/signed';
  const buffer = await composeMime({
    revision: 'test', host: 'localhost', port: 465, security: 'tls', username: '', password: null, retryAfter: null, hasError: false,
    from: 'notify@example.test', domain: 'example.test', selector: 'taskcup', privateKey, unsubscribeAddress: null,
  }, {
    to: 'recipient@example.test', id: '<message@example.test>', references: [], unsubscribe,
    subject: '[POST-35] Уточнить адрес', html: '<p>Проверка</p>', text: 'Проверка',
  });
  const headers = buffer.toString().split('\r\n\r\n')[0]!.replace(/\r\n[ \t]+/g, ' ');
  assert.ok(headers.includes('List-Unsubscribe: <' + unsubscribe + '>'));
  assert.ok(headers.includes('List-Unsubscribe-Post: List-Unsubscribe=One-Click'));
  const dkim = headers.split('\r\n').find(line => /^DKIM-Signature:/i.test(line));
  assert.match(dkim ?? '', /h=[^;]*list-unsubscribe:list-unsubscribe-post/);
});
