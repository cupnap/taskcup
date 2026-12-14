import assert from 'node:assert/strict';
import {test} from 'node:test';
import {supportedLocales, type Issue} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const personalFormats = {
  dateFormat: 'locale', hourCycle: 'locale', firstDayOfWeek: 'locale',
  dateTimePattern: 'd MMMM yyyy HH:mm',
};

test('user CSV uses the administrator’s language and regional timestamp settings', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await response(await f.request(f.admin, '/profile', 'PATCH', {
    name: 'Lea Schmidt', language: 'de', theme: 'dark', timeZone: 'Europe/Berlin',
    regionalFormats: personalFormats, regionalFormatsVersion: 1,
  }), 200);
  await f.db.pool.query("UPDATE users SET last_login_at='2026-01-02T18:12:00Z' WHERE id=$1", [f.member.id]);
  const path = '/users/export';
  await rejected(await f.request(f.viewer, path), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, path + '?from=unknown'), 400, 'INVALID_INPUT');
  const csv = await f.request(f.admin, path);
  assert.equal(csv.status, 200);
  assert.match(await csv.text(), /^ID,Name,E-Mail,Status,Letzte Anmeldung,[\s\S]*2 Januar 2026 19:12/);
});

test('archive CSV uses the viewer’s locale and retains visibility and input validation', async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.viewer, '/profile', 'PATCH', {
    name: 'Lea Schmidt', language: 'de', theme: 'dark', timeZone: 'Europe/Berlin',
    regionalFormats: personalFormats, regionalFormatsVersion: 1,
  }), 200);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Проверить накладную, склад №42',
  }), 201);
  await response(await f.request(f.admin, '/issues/' + issue.key + '/archive', 'POST'), 204);
  await f.db.pool.query("UPDATE issues SET archived_at='2026-01-02T23:15:00Z' WHERE id=$1", [issue.id]);
  const path = '/projects/' + f.main.id + '/issue-ops/archive/export';
  await rejected(await f.request(f.outsider, path), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, path + '?q=' + 'я'.repeat(1000)), 400, 'INVALID_INPUT');
  const csv = await f.request(f.viewer, path);
  assert.equal(csv.status, 200);
  assert.match(await csv.text(), /^Vorgangsschlüssel,Zusammenfassung,Archiviert am\r\nSHIP-\d+,"Проверить накладную, склад №42",3 Januar 2026 00:15\r\n$/);
});

test('API preserves error codes and details in the profile language', async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.member, '/profile', 'PATCH', {name: 'Lea Schmidt', language: 'de', theme: 'dark'}), 200);
  type Failure = {error: {code: string; message: string; details?: unknown}};
  const malformed = await response<Failure>(await f.request(f.member, f.list, 'POST', {title: ''}), 400);
  assert.deepEqual(malformed.error, {
    code: 'INVALID_INPUT', message: 'Ungültige Eingabe', details: [{code: 'too_small', path: ['title']}],
  });
  const denied = await response<Failure>(await f.request(f.member, '/users/export'), 403);
  assert.equal(denied.error.code, 'FORBIDDEN');
  assert.match(denied.error.message, /Berechtigung|Zugriff/);
  const missing = await response<Failure>(await f.request(f.member, '/issues/SHIP-99999'), 404);
  assert.deepEqual(missing.error, {code: 'NOT_FOUND', message: 'Vorgang nicht gefunden'});
});

test('Russian CSV export labels all its built-in fields and retains issue content', async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.member, '/profile', 'PATCH', {language: 'ru'}), 200);
  const title = 'Журнал приёмки контейнеров';
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title}), 201);
  const params = new URLSearchParams({q: 'key = ' + issue.key, fields: 'all', format: 'csv'});
  const result = await f.request(f.member, '/query/export?' + params);
  const body = await result.text();
  assert.equal(result.status, 200, body);
  const [header, row] = body.split('\r\n');
  for (const label of ['Создатель', 'Вложения', 'Комментарии', 'Количество форм',
    'Плановое начало', 'Плановое окончание', 'Цели', 'Категория']) {
    assert.ok(header?.split(',').includes(label), header);
  }
  assert.doesNotMatch(header!, /(?:^|,)[A-Za-z][A-Za-z.]+(?:,|$)/u);
  assert.ok(row?.includes(title));
});

test('all-fields CSV and Excel CSV label every built-in column in all supported locales', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Проверить реестр пломб, склад №42', extensions: {originalEstimate: 5400, remainingEstimate: 3600},
  }), 201);
  const get = (format: string, locale: string) => f.request(f.member, '/query/export?' + new URLSearchParams({
    q: 'key = ' + issue.key, fields: 'all', format, locale,
  }));
  const {issues: [row]} = await response<{issues: Record<string, unknown>[]}>(await get('json', 'ru'), 200);
  assert.ok(row);
  const keys = Object.keys(row);
  assert.equal(row.timeOriginalEstimate, row.originalEstimate);
  assert.equal(row.timeEstimate, row.remainingEstimate);
  const german: Record<string, string> = {
    creator: 'Erstellt von', securityLevel: 'Sicherheitsstufe', statusCategory: 'Statuskategorie',
    startDate: 'Startdatum', environment: 'Umgebung', epicName: 'Epic-Name', epicColor: 'Epic-Farbe',
    epicStatus: 'Epic-Status', flagged: 'Hindernis', votes: 'Stimmen', watchers: 'Beobachter',
    comments: 'Kommentare', attachmentNames: 'Dateianhänge', links: 'Verknüpfte Vorgänge',
  };
  assert.ok(Object.keys(german).every(key => keys.includes(key)));
  for (const locale of supportedLocales) for (const format of ['csv', 'excel-csv']) {
    const result = await get(format, locale);
    const csv = await result.text();
    assert.equal(result.status, 200, csv);
    const [header, data] = csv.replace(/^\ufeff/u, '').split('\r\n');
    const labels = [...header!.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^",]*))/gu)]
      .map(([, quoted, plain]) => quoted?.replaceAll('""', '"') ?? plain!);
    assert.ok(data?.includes(issue.key));
    assert.equal(labels.length, keys.length, locale + ' ' + format);
    assert.deepEqual(labels.filter(label => keys.includes(label)), [], locale + ' ' + format);
    if (locale === 'de') for (const [key, label] of Object.entries(german)) {
      assert.equal(labels[keys.indexOf(key)], label, format + ' ' + key);
    }
  }
});
