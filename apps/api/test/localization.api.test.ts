import assert from 'node:assert/strict';
import {readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {issueFixture, rejected, response} from './issues-fixture';

const formats = {dateFormat: 'iso', hourCycle: 'h23', firstDayOfWeek: 1};
const defaults = {dateFormat: 'locale', hourCycle: 'locale', firstDayOfWeek: 'locale'};
const profile = {name: 'Диспетчер Приёмки', language: 'ja', theme: 'dark'};
const adminPath = '/admin/settings';

test('new profiles inherit the live site language unless a user chooses an explicit language', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const read = () => f.request(f.member, '/profile').then(result =>
    response<{language: string; languageInherited: boolean; regionalFormatsVersion: number; keyboardShortcuts: boolean}>(result, 200));
  assert.equal((await read()).languageInherited, true);
  await response(await f.request(f.admin, adminPath, 'PATCH', {version: 1, language: 'de'}), 200);
  assert.equal((await read()).language, 'de');
  await response(await f.request(f.member, '/profile', 'PATCH', profile), 200);
  await response(await f.request(f.member, '/profile', 'PATCH', {keyboardShortcuts: false}), 200);
  await response(await f.request(f.admin, adminPath, 'PATCH', {version: 2, language: 'fa'}), 200);
  const fixed = await read();
  assert.equal(fixed.language, 'ja');
  assert.equal(fixed.languageInherited, false);
  await rejected(await f.request(f.member, '/profile', 'PATCH', {...profile, language: 'nonsense'}), 400, 'INVALID_INPUT');
  await response(await f.request(f.member, '/profile', 'PATCH', {
    ...profile, language: null, regionalFormatsVersion: fixed.regionalFormatsVersion,
  }), 200);
  const inherited = await read();
  assert.equal(inherited.languageInherited, true);
  assert.equal(inherited.language, 'fa');
  assert.equal(inherited.keyboardShortcuts, false);
});

test('administrator can install a complete interface catalog while other routes retain their JSON limit', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const modules = join(__dirname, '../../web/src/modules');
  const messages: Record<string, string> = {};
  for (const namespace of await readdir(modules, {withFileTypes: true})) {
    if (!namespace.isDirectory()) continue;
    const folder = join(modules, namespace.name);
    if (!(await readdir(folder)).includes('messages.ts')) continue;
    const dictionary = await import(join(folder, 'messages.ts')) as {
      default: Record<string, readonly [string, string]>;
    };
    for (const [key, pair] of Object.entries(dictionary.default))
      messages[namespace.name + '.' + key] = pair[1];
  }
  const path = adminPath + '/language-packs/en';
  const pack = {version: 1, messages, allowProtected: true};
  assert.ok(Object.keys(messages).length >= 4700);
  assert.ok(Buffer.byteLength(JSON.stringify(pack)) > 100 * 1024);
  await response(await f.request(f.admin, path, 'PUT', pack), 200);
  assert.deepEqual(await response(await f.request(f.admin, '/site/language-packs/en'), 200), {
    locale: 'en', messages,
  });
  await rejected(await f.request(f.admin, adminPath, 'PATCH', pack), 413, 'PAYLOAD_TOO_LARGE');
  await rejected(await f.request(f.admin, path, 'PUT', {
    version: 2, messages: {'identity.login': 'я'.repeat(500_000)},
  }), 413, 'PAYLOAD_TOO_LARGE');
});

test('locale and regional formats persist independently at site and profile level', async t => {
  const f = await issueFixture(t, undefined, undefined, {installation: 'unconfigured'});
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const initial = await response<Record<string, unknown>>(await f.request(f.member, '/profile'), 200);
  assert.equal(initial.language, 'en');
  assert.equal(initial.regionalFormats, null);
  assert.deepEqual((await response<Record<string, unknown>>(await fetch(f.base + '/site/settings'), 200)).regionalFormats, defaults);

  await rejected(await f.request(f.member, adminPath, 'PATCH', {version: 1, regionalFormats: formats}), 403, 'FORBIDDEN');
  const invalid = { ...formats, firstDayOfWeek: -21 };
  await rejected(await f.request(f.admin, adminPath, 'PATCH', {version: 1, regionalFormats: invalid}), 400, 'INVALID_INPUT');
  const saved = await response<Record<string, unknown>>(await f.request(f.admin, adminPath, 'PATCH', {
    version: 1, language: 'de', regionalFormats: formats,
  }), 200);
  assert.deepEqual(saved.regionalFormats, formats);
  const publicSite = await response<Record<string, unknown>>(await fetch(f.base + '/site/settings'), 200);
  assert.equal(publicSite.language, 'de');
  assert.deepEqual(publicSite.regionalFormats, formats);
  const service = await response<Record<string, unknown>>(await f.request(f.admin, '/service-accounts', 'POST', {
    name: 'Интеграция ночной смены',
  }), 201);
  assert.equal(service.language, 'de');
  assert.equal(Object.hasOwn(service, 'regionalFormats'), false);

  await rejected(await f.request(f.member, '/profile', 'PATCH', {
    ...profile, regionalFormats: invalid, regionalFormatsVersion: 1,
  }), 400, 'INVALID_INPUT');
  const personal = {...formats, firstDayOfWeek: 6, hourCycle: 'h12'};
  const updates = await Promise.all([
    f.request(f.member, '/profile', 'PATCH', {...profile, regionalFormats: personal, regionalFormatsVersion: 1}),
    f.request(f.member, '/profile', 'PATCH', {...profile, regionalFormats: personal, regionalFormatsVersion: 1}),
  ]);
  assert.deepEqual(updates.map(update => update.status).sort(), [200, 409]);
  const changed = await response<Record<string, unknown>>(updates.find(update => update.ok)!, 200);
  assert.deepEqual(changed.regionalFormats, personal);
  assert.equal(changed.language, 'ja');
  const reset = await response<Record<string, unknown>>(await f.request(f.member, '/profile', 'PATCH', {
    ...profile, regionalFormats: null, regionalFormatsVersion: changed.regionalFormatsVersion,
  }), 200);
  assert.equal(reset.regionalFormats, null);
  assert.equal(reset.regionalFormatsVersion, 3);
});

test('versioned language pack installation is restricted and public downloads contain only translations', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const path = '/admin/settings/language-packs/fr';
  const download = '/site/language-packs/fr';
  const messages = {
    'workspace.projects': 'Projets d’équipe',
    'query.diagnostic.invalidDate': 'Date invalide',
    'workspace.more': '{count, plural, one {Encore un résultat} other {Encore # résultats}}',
  };
  const pack = {version: 1, messages};
  await rejected(await f.request(f.member, path, 'PUT', pack), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, '/admin/settings/language-packs/%3F%3F%3F', 'PUT', pack), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, path, 'PUT', {version: 1, messages: {'__proto__': 'dangereux'}}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, path, 'PUT', {
    version: 1, messages: {'workspace.more': '{count, plural, one {Un résultat}}'},
  }), 400, 'INVALID_INPUT');
  const missing = await response(await fetch(f.base + download), 404);
  const installed = await response<{version: number}>(await f.request(f.admin, path, 'PUT', pack), 200);
  assert.deepEqual(await response(await fetch(f.base + download), 404), missing);
  assert.deepEqual(await response(await f.request(f.member, download), 200), {locale: 'fr', messages});
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  assert.deepEqual(await response(await fetch(f.base + download), 200), {locale: 'fr', messages});
  assert.deepEqual(await response(await fetch(f.base + '/site/language-packs'), 200), {version: installed.version, installed: ['fr']});
  const site = async () => response<{version: number; installedLanguages: string[]}>(await fetch(f.base + '/site/settings'), 200);
  assert.deepEqual((await site()).installedLanguages, ['fr']);
  await rejected(await f.request(f.admin, path, 'PUT', pack), 409, 'CONFLICT');
  await response(await f.request(f.admin, path, 'DELETE', {version: installed.version}), 200);
  assert.deepEqual((await site()).installedLanguages, []);
  assert.deepEqual(await response(await fetch(f.base + download), 404), missing);
  const {rows: [events]} = await f.db.pool.query<{count: number}>(
    "SELECT count(*)::int AS count FROM outbox_events WHERE type='admin-settings.changed'",
  );
  assert.equal(events?.count, 2);
  const {rows: [audit]} = await f.db.pool.query<{methods: string[]}>(
    "SELECT array_agg(method ORDER BY method) AS methods FROM audit_entries WHERE action='admin-settings.manage'",
  );
  assert.deepEqual(audit?.methods, ['DELETE', 'PUT']);
});

test('locale updates and pack changes have independent revisions and pack writes require administrator token scope', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const path = '/admin/settings/language-packs/fa';
  const messages = {'workspace.projects': 'پروژه‌های همگام‌شده'};
  const token = async (scopes: string[]) => (await response<{secret: string}>(await f.request(f.admin, '/profile/tokens', 'POST', {
    name: 'به‌روزرسانی زبان', scopes,
  }), 201)).secret;
  const put = async (secret: string, version: number) => fetch(f.base + path, {
    method: 'PUT', headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
    body: JSON.stringify({version, messages}),
  });
  await rejected(await put(await token(['read']), 1), 403, 'FORBIDDEN');
  const adminToken = await token(['system:admin']);
  const concurrent = await Promise.all([
    put(adminToken, 1),
    f.request(f.admin, adminPath, 'PATCH', {version: 1, language: 'fa'}),
  ]);
  assert.deepEqual(concurrent.map(result => result.status), [200, 200]);
  await rejected(await put(adminToken, 1), 409, 'CONFLICT');
  assert.deepEqual(await response(await f.request(f.admin, '/site/language-packs/fa'), 200), {locale: 'fa', messages});
  const spec = await response<{paths: Record<string, Record<string, unknown>>}>(await f.request(f.admin, '/openapi.json'), 200);
  assert.ok(spec.paths['/admin/settings/language-packs/{locale}']?.put);
  assert.ok(spec.paths['/site/language-packs/{locale}']?.get);
});

test('pack versions record changed keys and restore a revision subject to protected-message approval', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const path = adminPath + '/language-packs/de';
  const protectedMessage = {'identity.signIn': 'Am Taskcup anmelden'};
  const messages = {'workspace.projects': 'Projektübersicht', ...protectedMessage};
  await rejected(await f.request(f.admin, path, 'PUT', {version: 1, messages}), 400, 'INVALID_INPUT');
  for (const invalid of [
    {'workspace.projects': 'Dokument\u202Efdp.exe'},
    {'query.diagnostic.unknownField': '{value, number, ::currency/EUR}'},
  ]) await rejected(await f.request(f.admin, path, 'PUT', {version: 1, messages: invalid}), 400, 'INVALID_INPUT');
  const install = await response<{version: number}>(
    await f.request(f.admin, path, 'PUT', {version: 1, allowProtected: true, messages}), 200);
  const replace = await response<{version: number}>(await f.request(f.admin, path, 'PUT', {
    version: install.version, messages: {...messages, 'workspace.projects': 'Meine Projekte'},
  }), 200);
  const removed = await response<{version: number}>(await f.request(f.admin, path, 'DELETE', {version: replace.version}), 200);
  const read = '/site/language-packs/de';
  await rejected(await f.request(f.admin, read), 404, 'NOT_FOUND');
  const rollback = path + '/rollback';
  const restore = {version: removed.version, revision: install.version, allowProtected: true};
  await rejected(await f.request(f.member, rollback, 'POST', restore), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, rollback, 'POST', {...restore, allowProtected: false}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, rollback, 'POST', {...restore, revision: 3600}), 404, 'NOT_FOUND');
  const restored = await response<{version: number}>(await f.request(f.admin, rollback, 'POST', restore), 200);
  await rejected(await f.request(f.admin, rollback, 'POST', restore), 409, 'CONFLICT');
  assert.deepEqual(await response(await f.request(f.member, read), 200), {locale: 'de', messages});
  await rejected(await f.request(f.member, path + '/history'), 403, 'FORBIDDEN');
  const history = await response<{items: {revision: number; operation: string; changedKeys: string[]; actorId: string}[]}>(
    await f.request(f.admin, path + '/history'), 200);
  assert.deepEqual(history.items.map(({revision, operation, changedKeys, actorId}) => [revision, operation, changedKeys, actorId]), [
    [restored.version, 'rollback', ['identity.signIn', 'workspace.projects'], f.admin.id],
    [removed.version, 'remove', ['identity.signIn', 'workspace.projects'], f.admin.id],
    [replace.version, 'install', ['workspace.projects'], f.admin.id],
    [install.version, 'install', ['identity.signIn', 'workspace.projects'], f.admin.id],
  ]);
});
