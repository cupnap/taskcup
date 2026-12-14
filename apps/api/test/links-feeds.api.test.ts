import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue, Page, QuerySavedFilter, Sprint} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

type Feed = {id: string; kind: string; name: string; createdAt: string};
type Created = {feed: Feed; path: string};
type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const feedRoute = '/links/feeds';
const calendarRoute = '/links/calendar.ics';
const sheetRoute = '/links/spreadsheet.csv';
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const stamp = (offset: number) => day(offset).replaceAll('-', '');
const feedPath = (path: string) => path.replace(/^\/api(?=\/)/, '');
const read = (f: Fixture, path: string) => fetch(f.base + feedPath(path));

async function create(f: Fixture, person: Fixture['viewer'], input: unknown) {
  const reply = await f.request(person, feedRoute, 'POST', input);
  const result = await response<Created>(reply, 201);
  assert.equal(reply.headers.get('cache-control'), 'no-store');
  return result;
}

async function hide(f: Fixture, issue: Issue) {
  const {id} = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Только приёмка высшей категории', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + issue.key + '/security', 'PUT', {levelId: id}), 204);
}

function exportPolicy(projectId: string, blocks = ['export']) {
  return JSON.stringify([{name: 'Защита актов приёмки', blocks, projectIds: [projectId], exceptProjectIds: [], classifications: []}]);
}

test('RFC 5545 https://www.rfc-editor.org/rfc/rfc5545.html: secret calendar has scoped all-day issue and sprint events and refreshes current access', async t => {
  const f = await issueFixture(t);
  const title = 'Приёмка №17, склад; маркировка \\ ' + 'северный терминал '.repeat(6).trim();
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title, dueDate: day(2)}), 201);
  const hidden = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Скрытая маршрутная ведомость', dueDate: day(5)}), 201);
  await hide(f, hidden);
  await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Вне окна календаря', dueDate: day(45)}), 201);
  const other = await f.project('DOCK');
  await response<Issue>(await f.request(f.admin, '/projects/' + other.id + '/issues', 'POST', {
    title: 'Чужой проект приёмки', dueDate: day(2),
  }), 201);
  const {rows: [board]} = await f.db.pool.query<{id: string}>('SELECT id FROM boards WHERE project_id=$1', [f.main.id]);
  const sprint = await response<Sprint>(await f.request(f.member, '/boards/' + board!.id + '/sprints', 'POST', {
    name: 'Разбор возвратов, июнь', goal: '', startDate: day(1), endDate: day(8),
  }), 201);
  const filter = await response<QuerySavedFilter>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Ведомость для руководителя', q: 'project = SHIP', share: {kind: 'private'},
  }), 201);
  const filteredBoard = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Временный штаб', kind: 'scrum', filterId: filter.id,
  }), 201);
  await response<Sprint>(await f.request(f.admin, '/boards/' + filteredBoard.id + '/sprints', 'POST', {
    name: 'Ведомость закрытой смены', startDate: day(1), endDate: day(5),
  }), 201);
  const input = {kind: 'calendar', name: 'Поставки на календаре', projectId: f.main.id, pastDays: 0, futureDays: 10};
  assert.deepEqual(await response(await f.request(f.outsider, feedRoute, 'POST', input), 404),
    await response(await f.request(f.outsider, feedRoute, 'POST', {...input, projectId: randomUUID()}), 404));
  await rejected(await f.request(f.viewer, feedRoute, 'POST', {...input, projectId: 'мусор'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, feedRoute, 'POST', {...input, futureDays: -1}), 400, 'INVALID_INPUT');
  const {feed, path} = await create(f, f.viewer, input);
  assert.match(path, /^\/api\/links\/calendar\.ics\?key=[A-Za-z0-9_-]{43}$/);
  const key = new URL(path, 'https://taskcup.example.test').searchParams.get('key')!;
  const calendar = await read(f, path);
  assert.equal(calendar.status, 200);
  assert.match(calendar.headers.get('content-type') ?? '', /^text\/calendar\b/);
  assert.match(calendar.headers.get('cache-control') ?? '', /no-store/);
  const raw = await calendar.text();
  assert.ok(raw.split('\r\n').every(line => Buffer.byteLength(line) <= 75));
  assert.doesNotMatch(raw, /\uFFFD/u);
  const text = raw.replace(/\r\n /g, '');
  assert.match(text, /BEGIN:VCALENDAR\r\nVERSION:2\.0/);
  assert.ok(text.includes('UID:issue-' + issue.id + '@taskcup.test\r\n'));
  assert.ok(text.includes(`DTSTART;VALUE=DATE:${stamp(2)}\r\nDTEND;VALUE=DATE:${stamp(3)}`));
  assert.ok(text.includes(`DTSTART;VALUE=DATE:${stamp(1)}\r\nDTEND;VALUE=DATE:${stamp(9)}`));
  assert.ok(text.includes('SUMMARY:' + issue.key + ' Приёмка №17\\, склад\\; маркировка \\\\ '));
  assert.match(text, /SUMMARY:Разбор возвратов\\, июнь/);
  assert.doesNotMatch(text, /Скрытая|Чужой проект|Вне окна|Ведомость закрытой смены/);
  const listed = await response<Page<Feed>>(await f.request(f.viewer, feedRoute + '?kind=calendar&projectId=' + f.main.id), 200);
  assert.deepEqual(listed.items, [feed]);
  assert.ok(!JSON.stringify(listed).includes(key));
  assert.deepEqual(await response(await f.request(f.outsider, feedRoute + '/' + feed.id, 'DELETE'), 404),
    await response(await f.request(f.outsider, feedRoute + '/' + randomUUID(), 'DELETE'), 404));
  await rejected(await f.request(f.viewer, feedRoute + '/not-a-uuid', 'DELETE'), 400, 'INVALID_INPUT');
  await rejected(await read(f, calendarRoute + '?key=invalid'), 400, 'INVALID_INPUT');
  await rejected(await read(f, sheetRoute + '?' + new URLSearchParams({key})), 404, 'NOT_FOUND');

  // Content changes and privilege loss are both handled on refresh.
  await response(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {dueDate: day(4)}), 200);
  await response(await f.request(f.member, '/boards/' + board!.id + '/sprints/' + sprint.id, 'DELETE'), 204);
  await response(await f.request(f.admin, '/query/filters/' + filter.id, 'PATCH', {share: {kind: 'project', id: f.main.id}}), 200);
  const fresh = (await (await read(f, path)).text()).replace(/\r\n /g, '');
  assert.ok(fresh.includes('DTSTART;VALUE=DATE:' + stamp(4)));
  assert.match(fresh, /Ведомость закрытой смены/);
  assert.doesNotMatch(fresh, /Разбор возвратов/);
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1', [exportPolicy(f.main.id, ['publicLinks'])]);
  await rejected(await read(f, path), 404, 'NOT_FOUND');
  await f.db.pool.query("UPDATE policy_settings SET data_rules='[]'");
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [f.main.id, f.viewer.id]);
  await rejected(await read(f, path), 404, 'NOT_FOUND');
  await f.db.pool.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')", [f.main.id, f.viewer.id]);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.viewer.id]);
  await rejected(await read(f, path), 404, 'NOT_FOUND');
  await f.db.pool.query('UPDATE users SET active=true WHERE id=$1', [f.viewer.id]);
  await response(await f.request(f.viewer, feedRoute + '/' + feed.id, 'DELETE'), 204);
  await rejected(await read(f, path), 404, 'NOT_FOUND');
  const {rows} = await f.db.pool.query('SELECT action,object_id,event,object_name FROM audit_entries WHERE object_id=$1', [feed.id]);
  assert.deepEqual(rows, Array.from({length: 2}, () => ({action: 'links.feeds.manage', object_id: feed.id, event: null, object_name: null})));
  assert.ok(!JSON.stringify(rows).includes(key));
});

test('Google IMPORTDATA and Excel From Web use a formula-safe live CSV of the reader’s current TQL or saved filter', async t => {
  const f = await issueFixture(t);
  const open = await f.project('WHARF');
  const hidden = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Не показывать обычному читателю'}), 201);
  await hide(f, hidden);
  const ship = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: '=HYPERLINK("формула")', dueDate: day(9)}), 201);
  const wharf = await response<Issue>(await f.request(f.admin, '/projects/' + open.id + '/issues', 'POST', {title: 'Контейнеры, маркер "Север"'}), 201);
  for (const input of [{q: 'unknownField = 3'}, {q: '', filterId: randomUUID()}, {columns: ['bad column']}, {q: 'я'.repeat(8193)}])
    await rejected(await f.request(f.admin, feedRoute, 'POST', {kind: 'spreadsheet', name: 'Для склада', ...input}), 400,
      'q' in input && input.q === 'unknownField = 3' ? 'TQL_INVALID' : 'INVALID_INPUT');
  const {secret} = await response<{secret: string}>(await f.request(f.viewer, '/profile/tokens', 'POST', {name: 'Read only', scopes: ['read']}), 201);
  await rejected(await fetch(f.base + feedRoute, {
    method: 'POST', headers: {Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json'},
    body: JSON.stringify({kind: 'spreadsheet', name: 'Новый ключ'}),
  }), 403, 'FORBIDDEN');
  const {path} = await create(f, f.viewer, {kind: 'spreadsheet', name: 'Одобренные накладные', q: 'ORDER BY key DESC', columns: ['title', 'key', 'dueDate']});
  const first = await read(f, path);
  assert.equal(first.status, 200);
  assert.match(first.headers.get('content-type') ?? '', /^text\/csv\b/);
  assert.equal(first.headers.get('x-taskcup-export-scope'), 'full');
  assert.match(await first.text(), new RegExp('^title,key,dueDate\\r\\n"\'=HYPERLINK\\(""формула""\\)",' + ship.key + ',' + day(9) + '\\r\\n$', 'u'));
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1', [exportPolicy(f.main.id)]);
  await rejected(await read(f, path), 403, 'POLICIES_EXPORT_DENIED');
  await f.db.pool.query("UPDATE policy_settings SET data_rules='[]'");

  const filter = await response<QuerySavedFilter>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Заказы к отгрузке', q: 'key = ' + ship.key, share: {kind: 'project', id: f.main.id}, columns: ['key', 'title'],
  }), 201);
  const saved = await create(f, f.viewer, {kind: 'spreadsheet', name: 'Фильтр в таблице', filterId: filter.id});
  const filterPath = '/query/filters/' + filter.id;
  assert.match(await (await read(f, saved.path)).text(), new RegExp(ship.key));
  await response(await f.request(f.admin, filterPath, 'PATCH', {q: 'key = ' + wharf.key}), 200);
  assert.equal((await read(f, saved.path)).status, 200);
  assert.equal(await (await read(f, saved.path)).text(), 'key,title\r\n');
  await response(await f.request(f.admin, filterPath, 'PATCH', {share: {kind: 'private'}}), 200);
  await rejected(await read(f, saved.path), 404, 'NOT_FOUND');

  const full = await create(f, f.admin, {kind: 'spreadsheet', name: 'Таблица двух площадок', q: 'ORDER BY key DESC', columns: ['key', 'title']});
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1', [exportPolicy(f.main.id, ['publicLinks'])]);
  const partial = await read(f, full.path);
  assert.equal(partial.status, 200);
  assert.equal(partial.headers.get('x-taskcup-export-scope'), 'partial');
  assert.equal(await partial.text(), 'key,title\r\n' + wharf.key + ',"Контейнеры, маркер ""Север"""\r\n');
});

async function waitForQuery(t: TestContext, f: Fixture) {
  const deadline = performance.now() + 1500;
  while (performance.now() < deadline) {
    const {rowCount} = await f.db.pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
      AND application_name='taskcup-tql' AND wait_event_type='Lock'`);
    if (rowCount) return;
    await delay(10, undefined, {signal: t.signal});
  }
  assert.fail('The live feed must reach the export query before the credential is revoked');
}

test('revoking a spreadsheet feed while its live query is in flight prevents disclosure', async t => {
  const f = await issueFixture(t);
  await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Гидравлика: закрытая ведомость'}), 201);
  const {feed, path} = await create(f, f.viewer, {kind: 'spreadsheet', name: 'Живая таблица'});
  const lock = await f.db.pool.connect();
  let pending: Promise<Response> | undefined;
  try {
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE issues IN ACCESS EXCLUSIVE MODE');
    pending = read(f, path);
    await waitForQuery(t, f);
    await response(await f.request(f.viewer, feedRoute + '/' + feed.id, 'DELETE'), 204);
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
  await rejected(await pending!, 404, 'NOT_FOUND');
});
