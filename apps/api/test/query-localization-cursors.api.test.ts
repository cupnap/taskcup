import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {signPageCursor} from '../src/core/pagination';
import {issueFixture, response} from './issues-fixture';
import {captureStatements} from './query-plan-inspection';

async function pages(t: Parameters<typeof issueFixture>[0], titles: string[], filter: string, order: string) {
  const f = await issueFixture(t);
  const items = [];
  for (const title of titles) items.push(await response<Issue>(await f.request(f.member, f.list, 'POST', {title}), 201));
  const q = 'project = SHIP AND (' + filter + ') ORDER BY ' + order;
  async function get(limit: number, cursor?: string) {
    const params = new URLSearchParams({q, limit: String(limit)});
    if (cursor) params.set('cursor', cursor);
    const res = await f.request(f.member, '/query/search?' + params);
    const body = await res.json() as {items?: Issue[]; nextCursor?: string; count?: number; error?: {code: string; message: string}};
    return {status: res.status, keys: (body.items ?? []).map(item => item.key), cursor: body.nextCursor, code: body.error?.code, message: body.error?.message, count: body.count};
  }
  return {f, items, q, get};
}

async function oldCursors(f: Awaited<ReturnType<typeof issueFixture>>, q: string, cursor: string) {
  const actor = await f.app.get(AccessService).authenticate(f.member.cookie, false);
  assert.ok(actor);
  const layout = {keys: [{column: 'sort0', direction: 'asc', nulls: 'last'}], id: {column: 'id', direction: 'asc'}} as const;
  const payload = JSON.parse(Buffer.from(cursor.split('.')[0]!, 'base64url').toString('utf8')) as
    (string | null)[] | {tuple: (string | null)[]};
  const tuple = Array.isArray(payload) ? payload : payload.tuple;
  const base = ['tql', q, actor.id, actor.sessionId, actor.id, actor.sessionId, actor.readProjectId, actor.anonymous, actor.guest];
  const sign = (context: unknown[]) =>
    signPageCursor<{sort0: string; id: string}>(f.db, JSON.stringify(context), layout, tuple, f.db.pool);
  return {master: await sign(base), previous: await sign([...base, 'ru', 'russian'])};
}

test('old signed cursors from the previous release on the same query', async t => {
  const {f, items, q, get} = await pages(t, ['Акт передачи груза', 'Ведомость передачи груза'], 'created > "2000-01-01"', 'created ASC');
  const first = await get(1);
  assert.equal(first.status, 200);
  assert.ok(first.cursor);
  const {master, previous} = await oldCursors(f, q, first.cursor);
  const masterContinuation = await get(1, master);
  const priorP54 = await get(1, previous);
  t.diagnostic(JSON.stringify({first: first.keys, master: masterContinuation, priorP54}));
  assert.deepEqual(masterContinuation.keys, [items[1]!.key]);
  assert.equal(priorP54.status, 200);
  assert.deepEqual(priorP54.keys, [items[1]!.key]);
  const invalid = await get(1, previous.slice(0, -3) + '!!!');
  assert.equal(invalid.status, 400);
  assert.equal(invalid.code, 'INVALID_INPUT');
});

test('same keyset across title edit with unchanged sort keys', async t => {
  const {f, items, get} = await pages(t,
    ['Акт передачи груза', 'Ведомость передачи груза', 'Журнал передачи груза'], 'created > "2000-01-01"', 'issueNumber ASC');
  const first = await get(1);
  await response(await f.request(f.member, '/issues/' + items[0]!.key, 'PATCH', {title: 'Подписанный акт передачи груза'}), 200);
  const rest = await get(10, first.cursor);
  assert.deepEqual([...first.keys, ...rest.keys], items.map(item => item.key));
});

test('old signed cursors continue when sorting a uniform security level', async t => {
  const {f, items, q, get} = await pages(t, ['Акт таможенной проверки', 'Опись груза'],
    'level = "Таможенная сверка"', 'securityLevel ASC');
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Таможенная сверка', principals: ['role:admin', 'role:member'],
  }), 201);
  for (const issue of items)
    await response(await f.request(f.admin, '/issues/' + issue.key + '/security', 'PUT', {levelId: level.id}), 204);
  const capture = captureStatements(t);
  const {result: first, statements} = await capture(() => get(1));
  assert.equal(first.status, 200);
  assert.ok(first.cursor);
  assert.ok(statements.some(({sql}) => sql.includes('HAVING min(position)=max(position)')));
  const {previous} = await oldCursors(f, q, first.cursor);
  const rest = await get(1, previous);
  assert.equal(rest.status, 200);
  assert.deepEqual(rest.keys, items.map(item => item.key).filter(key => !first.keys.includes(key)));
});

async function useFrenchIndex(f: Awaited<ReturnType<typeof issueFixture>>) {
  await f.db.pool.query(`BEGIN;
    INSERT INTO query_regional_documents(configuration,source,source_id,issue_id,terms)
    SELECT 'french',0,id,id,query_weighted_document('french',title,description) FROM issues;
    UPDATE query_index_language SET active='french',requested='french' WHERE singleton;
    COMMIT`);
}

test('full-text cursor does not silently skip an earlier result when the active dictionary changes', async t => {
  const {f, q, get} = await pages(t, ['Les chevaux du dépôt', 'Contrôle cheval', 'Inventaire cheval'], 'summary ~ "cheval"', 'issueNumber ASC');
  await response(await f.request(f.member, '/profile', 'PATCH', {language: 'en'}), 200);
  const first = await get(1);
  assert.equal(first.status, 200);
  assert.deepEqual(first.keys, ['SHIP-2']);
  assert.ok(first.cursor);
  const {previous, master} = await oldCursors(f, q, first.cursor);
  assert.deepEqual((await get(10, previous)).keys, ['SHIP-3']);
  assert.equal((await get(10, master)).code, 'TQL_CURSOR_RESTART');
  await useFrenchIndex(f);
  const rest = await get(10, first.cursor);
  const fresh = await get(10);
  t.diagnostic(JSON.stringify({first: first.keys, rest, fresh}));
  assert.deepEqual(fresh.keys, ['SHIP-1', 'SHIP-2', 'SHIP-3']);
  assert.equal(rest.status, 400);
  assert.equal(rest.code, 'TQL_CURSOR_RESTART');
  assert.equal(rest.message, 'The query changed. Start the search again.');
});

test('negated text cursors also expire when the active dictionary changes', async t => {
  const {f, get} = await pages(t, ['Les chevaux du dépôt', 'Contrôle cheval', 'Сверка накладных', 'Запись в журнале'],
    'summary !~ "cheval"', 'issueNumber ASC');
  const first = await get(1);
  assert.deepEqual(first.keys, ['SHIP-1']);
  assert.ok(first.cursor);
  await useFrenchIndex(f);
  assert.deepEqual((await get(10)).keys, ['SHIP-3', 'SHIP-4']);
  assert.equal((await get(10, first.cursor)).code, 'TQL_CURSOR_RESTART');
});

test('full-text cursors request a restart in the new locale after a dictionary and profile switch', async t => {
  const {f, q, get} = await pages(t, ['Les chevaux du dépôt', 'Contrôle cheval', 'Inventaire cheval'], 'summary ~ "cheval"', 'issueNumber ASC');
  const first = await get(1);
  assert.deepEqual(first.keys, ['SHIP-2']);
  assert.ok(first.cursor);
  const {previous} = await oldCursors(f, q, first.cursor);
  await response(await f.request(f.member, '/profile', 'PATCH', {language: 'de'}), 200);
  await useFrenchIndex(f);
  for (const cursor of [first.cursor, previous]) {
    const rest = await get(10, cursor);
    assert.equal(rest.status, 400);
    assert.equal(rest.code, 'TQL_CURSOR_RESTART');
    assert.equal(rest.message, 'Die Abfrage wurde geändert. Starten Sie die Suche erneut.');
  }
  assert.deepEqual((await get(10)).keys, ['SHIP-1', 'SHIP-2', 'SHIP-3']);
});

test('calendar cursors request a restart when the time zone or first day of week changes', async t => {
  const {f, get} = await pages(t, ['Расписание разгрузки', 'Сверка накладных'],
    'created >= startOfWeek("-1w")', 'issueNumber ASC');
  for (const patch of [{timeZone: 'Pacific/Auckland'}, {
    regionalFormats: {dateFormat: 'locale', hourCycle: 'locale', firstDayOfWeek: 4}, regionalFormatsVersion: 1,
  }]) {
    const first = await get(1);
    assert.equal(first.status, 200);
    assert.ok(first.cursor);
    await response(await f.request(f.member, '/profile', 'PATCH', patch), 200);
    const next = await get(10, first.cursor);
    assert.equal(next.status, 400);
    assert.equal(next.code, 'TQL_CURSOR_RESTART');
  }
});
