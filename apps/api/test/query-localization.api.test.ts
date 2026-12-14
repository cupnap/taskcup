import assert from 'node:assert/strict';
import {test} from 'node:test';
import {type Issue} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {signPageCursor} from '../src/core/pagination';
import {QueryService} from '../src/modules/query';
import {issueFixture, response} from './issues-fixture';

const profile = {name: 'Диспетчер Приёмки', language: 'fr', theme: 'dark'};
const badDate = '/query/search?' + new URLSearchParams({q: 'created > "2026-02-31"'});

test('TQL continues a signed pre-localization cursor after switching the profile language', async t => {
  const f = await issueFixture(t);
  const first = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Первая накладная'}), 201);
  const second = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Вторая накладная'}), 201);
  await f.db.pool.query(`UPDATE issues SET created_at=CASE id WHEN $1 THEN timestamptz '2026-04-04 10:00:00+00'
    ELSE timestamptz '2026-04-04 10:01:00+00' END WHERE id IN ($1,$2)`, [first.id, second.id]);
  const q = 'key IN (' + first.key + ', ' + second.key + ') ORDER BY created ASC';
  const route = '/query/search?' + new URLSearchParams({q, limit: '1'});
  const actor = await f.app.get(AccessService).authenticate(f.member.cookie, false);
  assert.ok(actor);
  const page = await response<{items: Issue[]; nextCursor: string}>(await f.request(f.member, route), 200);
  assert.equal(page.items[0]?.key, first.key);
  const tuple = JSON.parse(Buffer.from(page.nextCursor.split('.')[0]!, 'base64url').toString('utf8')) as string[];
  const context = JSON.stringify(['tql', q, actor.id, actor.sessionId,
    actor.id, actor.sessionId, actor.readProjectId, actor.anonymous, actor.guest]);
  const legacy = await signPageCursor<Record<string, unknown>>(f.db, context, {
    keys: [{column: 'sort0', direction: 'asc', nulls: 'last'}], id: {column: 'id', direction: 'asc'},
  }, tuple, f.db.pool);
  await response(await f.request(f.member, '/profile', 'PATCH', profile), 200);
  const result = await response<{items: Issue[]; nextCursor: string | null}>(
    await f.request(f.member, route + '&cursor=' + encodeURIComponent(legacy)), 200);
  assert.deepEqual(result.items.map(item => item.key), [second.key]);
  assert.equal(result.nextCursor, null);
});

test('TQL and CSV honor Accept-Language and the installed language pack', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await response(await f.request(f.member, '/profile', 'PATCH', {...profile, language: 'pt-BR'}), 200);
  await response(await f.request(f.admin, '/admin/settings/language-packs/pt-BR', 'PUT', {
    version: 1, messages: {
      'query.diagnostic.invalidDate': 'Data rejeitada na camada de idioma',
      'query.diagnostic.escape': 'Sequência de escape local inválida',
    },
  }), 200);

  const current = await f.request(f.member, badDate);
  assert.equal(current.headers.get('content-language'), 'pt-BR');
  assert.match((await response<{error: {message: string}}>(current, 400)).error.message, /^Data rejeitada na camada de idioma/);
  const browser = await fetch(f.base + badDate, {headers: {
    cookie: f.member.cookie, 'accept-language': 'en-US, en;q=0.8',
  }});
  assert.equal(browser.headers.get('content-language'), 'pt-BR');
  assert.match((await response<{error: {message: string}}>(browser, 400)).error.message, /^Data rejeitada na camada de idioma/);
  const {secret} = await response<{secret: string}>(await f.request(f.member, '/profile/tokens', 'POST', {
    name: 'Saisie du catalogue', scopes: ['read'],
  }), 201);
  const headers = {authorization: 'Bearer ' + secret, 'accept-language': 'de-DE;q=1, fr;q=0.5'};
  const german = await fetch(f.base + badDate, {headers});
  assert.equal(german.headers.get('content-language'), 'de');
  assert.match(german.headers.get('vary') ?? '', /Accept-Language/i);
  assert.match((await response<{error: {message: string}}>(german, 400)).error.message, /^Ungültiges Datum/);
  const csv = await fetch(f.base + '/query/export?' + new URLSearchParams({q: 'project = SHIP', columns: 'type,status'}), {headers});
  assert.equal(csv.status, 200);
  assert.match(await csv.text(), /^Typ,Status\r\n/);
  const bearer = await fetch(f.base + badDate, {headers: {authorization: 'Bearer ' + secret, 'accept-language': 'pt-AO'}});
  assert.equal(bearer.headers.get('content-language'), 'pt-BR');
  assert.match((await response<{error: {message: string}}>(bearer, 400)).error.message, /^Data rejeitada na camada de idioma/);
});

test('TQL diagnoses invalid dates in the account language and picks up installed pack changes', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await response(await f.request(f.member, '/profile', 'PATCH', profile), 200);
  async function diagnostic() {
    const {error} = await response<{error: {code: string; message: string; details: {reason: string}}}>(
      await f.request(f.member, badDate), 400,
    );
    assert.equal(error.code, 'TQL_INVALID');
    assert.equal(error.details.reason, 'invalidDate');
    return error.message;
  }
  assert.match(await diagnostic(), /^Date non valide/);
  await response(await f.request(f.admin, '/admin/settings', 'PATCH', {version: 1, language: 'fr'}), 200);
  await response(await f.request(f.viewer, '/profile', 'PATCH', {...profile, language: 'ru'}), 200);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'anyone') WHERE action IN ('project.view','issue.view')");
  const path = '/admin/settings/language-packs/fr';
  const {version} = await response<{version: number}>(await f.request(f.admin, path, 'PUT', {
    version: 1, messages: {
      'query.diagnostic.invalidDate': 'Date impossible dans notre calendrier',
      'query.diagnostic.escape': 'Caractère d’échappement inconnu',
    },
  }), 200);
  assert.match(await diagnostic(), /^Date impossible dans notre calendrier/);
  const anonymous = await response<{error: {message: string}}>(await fetch(f.base + badDate, {headers: {'accept-language': 'sw'}}), 400);
  assert.match(anonymous.error.message, /^Date impossible dans notre calendrier/);
  const german = await fetch(f.base + badDate, {headers: {'accept-language': 'pt-AO;q=0, de-DE;q=0.9, en;q=0.4'}});
  assert.equal(german.headers.get('content-language'), 'de');
  assert.match((await response<{error: {message: string}}>(german, 400)).error.message, /^Ungültiges Datum/);
  const suggestions = '/query/jql/autocompletedata/suggestions?' + new URLSearchParams({fieldName: '"bad\\q"'});
  const malformed = await response<{error: {message: string; details: {reason: string}}}>(
    await f.request(f.member, suggestions), 400,
  );
  assert.equal(malformed.error.details.reason, 'escape');
  assert.match(malformed.error.message, /^Caractère d’échappement inconnu/);
  await response(await f.request(f.admin, path, 'DELETE', {version}), 200);
  assert.match(await diagnostic(), /^Date non valide/);
  const russian = await response<{error: {message: string}}>(await f.request(f.viewer, badDate), 400);
  assert.match(russian.error.message, /^Некорректная дата/);
});

test('TQL week boundaries honor site and individual week starts across pooled requests', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const {rows: [clock]} = await f.db.pool.query<{day: number}>("SELECT extract(dow FROM now() AT TIME ZONE 'UTC')::int AS day");
  const regionalFormats = {firstDayOfWeek: clock!.day, dateFormat: 'iso', hourCycle: 'h23'};
  await response(await f.request(f.admin, '/admin/settings', 'PATCH', {version: 1, regionalFormats}), 200);
  await response(await f.request(f.member, '/profile', 'PATCH', {
    ...profile, regionalFormatsVersion: 1, regionalFormats: {...regionalFormats, firstDayOfWeek: (clock!.day + 1) % 7},
  }), 200);
  const created = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Ночная ревизия склада в воскресенье'}), 201);
  await f.db.pool.query(`
    UPDATE issues SET created_at=(date_trunc('day',now() AT TIME ZONE 'UTC') - interval '12 hours') AT TIME ZONE 'UTC'
    WHERE id=$1
  `, [created.id]);
  const q = 'key = ' + created.key + ' AND created >= startOfWeek() AND created <= endOfWeek()';
  const query = '/query/search?' + new URLSearchParams({q});
  const users = [f.member, f.admin, f.member];
  const matches = [];
  for (const user of users) {
    const result = await response<{count: number}>(await f.request(user, query), 200);
    matches.push(result.count);
  }
  assert.deepEqual(matches, [1, 0, 1]);
  const service = f.app.get(QueryService);
  const background = await f.db.transaction(async ({client}) => {
    const result = [];
    for (const user of users) result.push(await service.matchingIssues(client,
      {id: user.id, sessionId: '', sysadmin: user.id === f.admin.id}, q, [f.main.id], null, 2));
    return result;
  });
  assert.deepEqual(background, [[created.id], [], [created.id]]);
  const csv = await f.request(f.member, '/query/export?' + new URLSearchParams({q, columns: 'key,updatedAt'}));
  assert.equal(csv.status, 200);
  assert.match(await csv.text(), /^Clé du ticket,Date de mise à jour\r\nSHIP-\d+,\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
});

test('transactional and interactive TQL apply the same calendar bounds in six personal time zones', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Граница календарного периода'}), 201);
  const service = f.app.get(QueryService);
  const actor = {id: f.member.id, sessionId: '', sysadmin: false};
  const zones = ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Australia/Lord_Howe', 'Pacific/Chatham',
    'Europe/Berlin', 'America/St_Johns'];
  for (const timeZone of zones) {
    await response(await f.request(f.member, '/profile', 'PATCH', {
      ...profile, timeZone, regionalFormatsVersion: zones.indexOf(timeZone) + 1,
      regionalFormats: {firstDayOfWeek: 0, dateFormat: 'locale', hourCycle: 'locale'},
    }), 200);
    for (const unit of ['Day', 'Week', 'Month'] as const) {
      const {rows: [boundary]} = await f.db.pool.query<{at: Date}>(`
        SELECT ((date_trunc($2, (now() AT TIME ZONE $1) + $3::interval) - $3::interval) AT TIME ZONE $1) AS at
      `, [timeZone, unit.toLowerCase(), unit === 'Week' ? '1 day' : '0 days']);
      for (const adjustment of [-1000, 1000]) {
        await f.db.pool.query('UPDATE issues SET created_at=$2 WHERE id=$1',
          [issue.id, new Date(boundary!.at.getTime() + adjustment)]);
        const q = `key = ${issue.key} AND created >= startOf${unit}() AND created <= endOf${unit}()`;
        const interactive = await response<{count: number}>(
          await f.request(f.member, '/query/search?' + new URLSearchParams({q})), 200);
        const transactional = await f.db.transaction(({client}) =>
          service.matchingIssues(client, actor, q, [f.main.id], null, 2));
        const expected = adjustment > 0;
        const context = timeZone + ' ' + unit + ' ' + adjustment;
        assert.equal(interactive.count, Number(expected), context);
        assert.deepEqual(transactional, expected ? [issue.id] : [], context);
      }
    }
  }
});
