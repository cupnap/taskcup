import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {CustomFieldDefinition, CustomFieldKind, Issue, QueryIssue} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {signPageCursor} from '../src/core/pagination';
import {SecretStore} from '../src/modules/secrets';
import {issueFixture, response} from './issues-fixture';
import {issueToolClient} from './mcp-issues-client';
import {captureStatements, isPageStatement} from './query-plan-inspection';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type Page = {items: QueryIssue[]; nextCursor: string | null};
const restart = {code: 'TQL_CURSOR_RESTART', message: 'Запрос изменился. Начните поиск заново.'};
const fields = (f: Fixture) => '/projects/' + f.main.id + '/custom-fields';
const order = (field: CustomFieldDefinition) => 'project = SHIP ORDER BY cf[' + field.id + '], issueNumber';

function native(f: Fixture, q: string, cursor?: string, limit = 1) {
  return f.request(f.admin, '/query/search?' + new URLSearchParams({q, limit: String(limit), ...(cursor && {cursor})}));
}

function jira(f: Fixture, q: string, nextPageToken?: string) {
  const params = new URLSearchParams({jql: q, maxResults: '1', fields: 'summary', ...(nextPageToken && {nextPageToken})});
  return fetch(new URL('/rest/api/3/search?' + params, f.base), {headers: {cookie: f.admin.cookie}});
}

async function setup(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  const issues = [];
  for (const title of ['Опись груза из архива', 'Пломба для партии со склада', 'Приёмка на терминале'])
    issues.push(await response<Issue>(await f.request(f.admin, f.list, 'POST', {title}), 201));
  const field = async (name: string, kind: CustomFieldKind, options: string[] = []) =>
    response<CustomFieldDefinition>(await f.request(f.admin, fields(f), 'POST', {name, kind, options}), 201);
  const change = async (def: CustomFieldDefinition, kind: CustomFieldKind, options: string[] = []) =>
    response<CustomFieldDefinition>(await f.request(f.admin, fields(f) + '/' + def.id, 'PATCH', {kind, options}), 200);
  const value = async (issue: Issue, def: CustomFieldDefinition, next: unknown) =>
    response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {extensions: {customFields: {[def.id]: next}}}), 200);
  return {f, issues, field, change, value};
}

async function firstCursor(f: Fixture, q: string, key: string) {
  const page = await response<Page>(await native(f, q), 200);
  assert.equal(page.items[0]?.key, key);
  assert.ok(page.nextCursor);
  return page.nextCursor;
}

async function legacyTextCursor(f: Fixture, q: string, issue: Issue) {
  const actor = await f.app.get(AccessService).authenticate(f.admin.cookie, false);
  assert.ok(actor);
  const context = ['tql', q, actor.id, actor.sessionId, actor.id, actor.sessionId, actor.readProjectId, actor.anonymous, actor.guest];
  const layout = {keys: [{column: 'sort0'}, {column: 'sort1'}], id: {column: 'id'}} as const;
  return signPageCursor(f.db, JSON.stringify(context), layout, ['Архив', '1', issue.id], f.db.pool);
}

test('text boundary after a field becomes numeric requests a restart on native, Jira v3 and MCP', async t => {
  const {f, issues: [first, second, last], field, change, value} = await setup(t);
  const def = await field('Код накладной', 'text');
  await value(first!, def, 'Архив');
  const q = order(def);
  const nativeCursor = await firstCursor(f, q, first!.key);
  const legacy = await legacyTextCursor(f, q, first!);
  assert.deepEqual((await response<Page>(await native(f, q, legacy, 10), 200)).items.map(({key}) => key),
    [second!.key, last!.key]);
  const {nextPageToken} = await response<{nextPageToken: string}>(await jira(f, q), 200);
  assert.ok(nextPageToken);
  const mcp = await issueToolClient(f, f.admin, ['read'], false);
  const {nextCursor} = await mcp<Page>('searchIssuesUsingTql', {tql: q, limit: 1});
  assert.ok(nextCursor);
  await value(first!, def, null);
  await change(def, 'number');
  await value(last!, def, 42);

  const capture = captureStatements(t);
  for (const [label, load] of [
    ['native', () => native(f, q, nativeCursor)],
    ['legacy native', () => native(f, q, legacy)],
    ['Jira v3', () => jira(f, q, nextPageToken)],
  ] as const) {
    await t.test(label, async () => {
      const {result, statements} = await capture(load);
      assert.deepEqual(await response(result, 400), {error: restart});
      assert.ok(!statements.some(({sql}) => isPageStatement(sql)));
    });
  }
  await t.test('MCP TQL', async () => {
    assert.deepEqual(await mcp('searchIssuesUsingTql', {tql: q, limit: 1, cursor: nextCursor}, false),
      {status: 400, ...restart});
  });
  const result = await response<{issues: {key: string}[]}>(await f.request(f.admin,
    '/query/export?' + new URLSearchParams({q, columns: 'key', format: 'json'})), 200);
  assert.deepEqual(result.issues.map(({key}) => key), [last!.key, first!.key, second!.key]);
  const tampered = await response<{error: {code: string}}>(await native(f, q, nativeCursor + 'x'), 400);
  assert.equal(tampered.error.code, 'INVALID_INPUT');
});

test('custom sort cursor compatibility across every ordered pair of field types', async t => {
  const {f, issues: [first, second, last], field, change, value} = await setup(t);
  const kinds = ['text', 'number', 'date', 'user', 'select', 'labels'] as const;
  const textSort = new Set<typeof kinds[number]>(['text', 'user', 'select']);
  const options = (kind: typeof kinds[number]) => kind === 'select' ? ['Архив', 'Гавань', 'Терминал'] : [];
  const values = {
    text: 'Архив', number: 42, date: '2024-02-29', user: f.member.id, select: 'Архив', labels: ['Тара, класс "Б"', 'бордюр'],
  };
  for (const source of kinds) {
    const def = await field('Ключ сортировки ' + source, source, options(source));
    await value(first!, def, values[source]);
    const q = order(def);
    const cursor = await firstCursor(f, q, first!.key);
    await value(first!, def, null);
    for (const target of kinds) {
      await t.test(source + ' → ' + target, async () => {
        await value(last!, def, null);
        await change(def, target, options(target));
        await value(last!, def, values[target]);
        const compatible = source === target || textSort.has(source) && textSort.has(target);
        const result = await native(f, q, cursor, 10);
        if (!compatible) {
          assert.deepEqual(await response(result, 400), {error: restart});
        } else {
          const page = await response<Page>(result, 200);
          assert.equal(page.nextCursor, null);
          const beforeBoundary = source === 'user' && target !== 'user';
          assert.deepEqual(page.items.map(({key}) => key), beforeBoundary
            ? [first!.key, second!.key] : [last!.key, first!.key, second!.key]);
        }
      });
    }
  }
});

test('cursor survives a free option removal and an empty type change, and rejects a deleted field', async t => {
  const {f, issues: [first, second, last], field, change, value} = await setup(t);
  const phase = await field('Этап склада', 'select', ['Архив', 'Гавань', 'Терминал']);
  await value(first!, phase, 'Архив');
  await value(second!, phase, 'Гавань');
  const phaseQuery = order(phase);
  const phaseCursor = await firstCursor(f, phaseQuery, first!.key);
  await change(phase, 'select', ['Архив', 'Гавань']);
  assert.deepEqual((await response<Page>(await native(f, phaseQuery, phaseCursor, 10), 200)).items.map(({key}) => key),
    [second!.key, last!.key]);

  const empty = await field('Допуск к разгрузке', 'text');
  const emptyQuery = order(empty);
  const emptyCursor = await firstCursor(f, emptyQuery, first!.key);
  await change(empty, 'number');
  assert.deepEqual((await response<Page>(await native(f, emptyQuery, emptyCursor, 10), 200)).items.map(({key}) => key),
    [second!.key, last!.key]);

  await response(await f.request(f.admin, fields(f) + '/' + empty.id + '?confirm=true', 'DELETE'), 204);
  const deleted = await response<{error: {code: string}}>(await native(f, emptyQuery, emptyCursor), 400);
  assert.equal(deleted.error.code, 'TQL_INVALID');
});

test('cursor continues in order after uninstalling its sort field plugin', async t => {
  const {f, issues: [first, second, last], value} = await setup(t);
  const key = 'tare-registry';
  const installation = randomUUID();
  const manifest = {
    schemaVersion: 1, key, version: '1.0.0', kind: 'remote', baseUrl: f.base,
    scopes: ['read'], events: [], modules: [], name: 'Паспорт тары', author: 'Склад', description: '',
    fieldTypes: [{key: 'weight', title: {ru: 'Вес тары', en: 'Tare weight'}, kind: 'number', display: 'badge'}],
  };
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const account = await response<{id: string}>(await f.request(f.admin, '/service-accounts', 'POST', {name: 'Реестр тары'}), 201);
  const token = await response<{id: string}>(await f.request(f.admin, '/service-accounts/' + account.id + '/tokens', 'POST',
    {name: 'Приёмка', scopes: ['read']}), 201);
  await f.db.pool.query(`INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id,project_ids)
    VALUES($1,$2,$3,true,$4,$5,ARRAY[$6::uuid])`, [installation, key, manifest, account.id, token.id, f.main.id]);
  const client = await f.db.pool.connect();
  try {
    await f.app.get(SecretStore).put(client, {namespace: 'plugin-signing', reference: installation}, randomUUID());
  } finally {
    client.release();
  }
  const def = await response<CustomFieldDefinition>(await f.request(f.admin, fields(f), 'POST', {
    name: 'Вес тары', kind: 'number', pluginType: {pluginKey: key, key: 'weight'},
  }), 201);
  await value(first!, def, 42);
  await value(second!, def, 72.5);
  const q = order(def);
  const cursor = await firstCursor(f, q, first!.key);
  await response(await f.request(f.admin, '/admin/plugins/' + key, 'DELETE', {confirm: true}), 202);
  const page = await response<Page>(await native(f, q, cursor, 10), 200);
  assert.deepEqual(page.items.map(({key: issueKey}) => issueKey), [second!.key, last!.key]);
  assert.equal(page.nextCursor, null);
});

test('a same-name sort requests a restart when its typed key layout changes', async t => {
  const {f, issues: [first], field, value, change} = await setup(t);
  const name = 'Маркировка груза';
  const def = await field(name, 'text');
  const rail = await f.project('RAIL');
  const other = await response<CustomFieldDefinition>(await f.request(f.admin, '/projects/' + rail.id + '/custom-fields',
    'POST', {name, kind: 'text'}), 201);
  await response(await f.request(f.admin, '/projects/' + rail.id + '/issues', 'POST', {
    title: 'Партия с железнодорожной накладной', extensions: {customFields: {[other.id]: 'Терминал'}},
  }), 201);
  await value(first!, def, '42');
  const q = 'ORDER BY "Маркировка груза", key';
  const cursor = await firstCursor(f, q, first!.key);
  await value(first!, def, null);
  await change(def, 'number');
  await value(first!, def, 42);
  assert.deepEqual(await response(await native(f, q, cursor), 400), {error: restart});
});
