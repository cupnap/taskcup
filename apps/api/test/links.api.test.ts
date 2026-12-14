import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

type Link = {id: string; version: number; title: string; url: string; kind: string; display: string};
const page = {
  title: 'Регламент склада № 43', url: 'https://wiki.example.test/wiki/spaces/OPS/pages/123/Operations',
  kind: 'page', display: 'card',
};
const design = {title: 'Карточка поставки', url: 'https://www.figma.com/design/Ab12Cd34Ef/Ship?node-id=1-2',
  kind: 'design', display: 'embed'};

test('project Pages can be managed, read, paginated and edited once per revision', async t => {
  const {base, request, admin, member, viewer, outsider, main, db} = await issueFixture(t);
  await db.pool.query("UPDATE policy_settings SET outgoing_domains=ARRAY['127.0.0.1']");
  const path = '/projects/' + main.id + '/pages';
  assert.deepEqual(await response(await request(viewer, path), 200), {items: [], nextCursor: null});
  const spec = await response<{paths: Record<string, Record<string, {'x-token-scopes': string[]}>>}>(await fetch(base + '/openapi.json'), 200);
  assert.ok(spec.paths['/projects/{projectId}/pages']?.get?.['x-token-scopes'].includes('read'));
  assert.deepEqual(spec.paths['/projects/{projectId}/pages']?.post?.['x-token-scopes'], ['project:admin']);
  await rejected(await request(member, path, 'POST', page), 403, 'FORBIDDEN');
  assert.deepEqual(await response(await request(outsider, path), 404),
    await response(await request(outsider, '/projects/' + randomUUID() + '/pages'), 404));
  for (const url of ['file:///etc/example', 'https://name:pass@example.test', 'https://example.test/\u0000', 'javascript:alert(1)']) {
    await rejected(await request(admin, path, 'POST', {...page, url}), 400, 'INVALID_INPUT');
  }
  const first = await response<Link>(await request(admin, path, 'POST', page), 201);
  assert.equal(first.version, 1);
  assert.equal(first.url, page.url);
  const second = await response<Link>(await request(admin, path, 'POST', {
    ...page, title: 'Шаблон проверки', url: 'https://wiki.example.test/Quality',
  }), 201);
  const slice = await response<Page<Link>>(await request(viewer, path + '?limit=1'), 200);
  const last = await response<Page<Link>>(await request(viewer, path + '?limit=1&cursor=' + encodeURIComponent(slice.nextCursor!)), 200);
  assert.deepEqual([...slice.items, ...last.items].map(link => link.id).sort(), [first.id, second.id].sort());
  const item = path + '/' + first.id;
  await rejected(await request(admin, path + '/broken-id', 'PUT', {...page, version: 1}), 400, 'INVALID_INPUT');
  const edits = await Promise.all(['Проверка I', 'Проверка II'].map(title =>
    request(admin, item, 'PUT', {...page, title, version: first.version})));
  assert.deepEqual(edits.map(result => result.status).sort(), [200, 409]);
  await rejected(await request(admin, item + '?version=1', 'DELETE'), 409, 'CONFLICT');
  await response(await request(admin, item + '?version=2', 'DELETE'), 204);
  const {rows} = await db.pool.query<{payload: Record<string, unknown>}>(
    `SELECT payload FROM outbox_events WHERE type='links.changed' AND payload->>'linkId'=$1 ORDER BY position`, [first.id],
  );
  assert.deepEqual(rows.map(row => row.payload.operation), ['created', 'updated', 'deleted']);
  assert.doesNotMatch(JSON.stringify(rows), /atlassian|Проверка|Регламент/);
  const audited = await db.pool.query(`SELECT method,route,object_name FROM audit_entries
    WHERE action='links.pages.manage' AND object_id=$1 ORDER BY at`, [first.id]);
  assert.deepEqual(audited.rows.map(row => row.method), ['POST', 'PUT', 'DELETE']);
  assert.ok(audited.rows.every(row => row.object_name === null && row.route.startsWith('/projects/:projectId/pages')));
});

test('issue designs and wiki links respect issue visibility, read scopes, and preserve existing remote links', async t => {
  const {base, db, request, admin, member, viewer, list, main} = await issueFixture(t);
  await db.pool.query("UPDATE policy_settings SET outgoing_domains=ARRAY['127.0.0.1']");
  const issue = await response<Issue>(await request(member, list, 'POST', {title: 'Согласовать макет приёмки'}), 201);
  const path = '/issues/' + issue.key;
  const legacy = {object: {title: 'Существующая внешняя ссылка', url: 'https://example.test/ship'}};
  const remote = await response<{id: string}>(await request(member, path + '/remote-links', 'POST', legacy), 201);
  await rejected(await request(viewer, path + '/external-links', 'POST', design), 403, 'FORBIDDEN');
  await rejected(await request(member, path + '/external-links', 'POST', {...design, url: 'https://figma.com.example.test/design/Ab12Cd34Ef/Ship'}), 400, 'INVALID_INPUT');
  const figma = await response<Link>(await request(member, path + '/external-links', 'POST', design), 201);
  const wiki = await response<Link>(await request(member, path + '/external-links', 'POST', page), 201);
  const details = await response<Page<Link>>(await request(viewer, path + '/external-links?kind=design'), 200);
  assert.deepEqual(details.items.map(link => link.id), [figma.id]);
  assert.equal((await response<Page<Link>>(await request(viewer, path + '/external-links?kind=page'), 200)).items[0]?.id, wiki.id);
  assert.deepEqual(await response(await request(viewer, path + '/remote-links/' + remote.id), 200), {...legacy, id: remote.id});
  const {secret} = await response<{secret: string}>(await request(member, '/profile/tokens', 'POST', {
    name: 'Чтение макетов', scopes: ['read'],
  }), 201);
  const headers = {authorization: 'Bearer ' + secret, 'content-type': 'application/json'};
  await response(await fetch(base + path + '/external-links', {headers}), 200);
  await rejected(await fetch(base + path + '/external-links', {headers, method: 'POST', body: JSON.stringify(design)}), 403, 'FORBIDDEN');
  const level = await response<{id: string}>(await request(admin, '/projects/' + main.id + '/permission-levels',
    'POST', {name: 'Закрыто для подрядчиков', principals: ['role:admin']}), 201);
  await response(await request(admin, path + '/security', 'PUT', {levelId: level.id}), 204);
  assert.deepEqual(await response(await request(viewer, path + '/external-links'), 404),
    await response(await request(viewer, '/issues/SHIP-99550/external-links'), 404));
  await response(await request(admin, path + '/external-links/' + figma.id + '?version=1', 'DELETE'), 204);
  const history = JSON.stringify(await response(await request(admin, path + '/history'), 200));
  assert.match(history, /"field":"externalLink","before":null,"after":\{"title":"Карточка поставки","operation":"deleted"\}/);
  assert.doesNotMatch(history, /figma\.com|Ab12Cd34Ef|https:/);
});

test('hidden issue links and missing links return identical 404s and stay outside search results', async t => {
  const f = await issueFixture(t);
  const hidden = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Закрытая проверка поставщика'}), 201);
  const visible = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Плановая проверка склада'}), 201);
  const hiddenPath = '/issues/' + hidden.key;
  const missingPath = '/issues/SHIP-99999';
  const visiblePath = '/issues/' + visible.key;
  const hiddenLink = {...page, url: 'https://wiki.example.test/quality/' + hidden.key, display: 'url'};
  const smart = await response<Link>(await f.request(f.admin, hiddenPath + '/external-links', 'POST', hiddenLink), 201);
  const globalId = 'carriers:quality:' + hidden.key;
  const remoteInput = {globalId, object: {url: hiddenLink.url + '/report', title: 'Отчёт по проверке'}};
  const remote = await response<{id: string}>(await f.request(f.admin, hiddenPath + '/remote-links', 'POST', remoteInput), 201);
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Только руководитель', principals: ['user:' + f.admin.id],
  }), 201);
  await response(await f.request(f.admin, hiddenPath + '/security', 'PUT', {levelId: level.id}), 204);

  const update = {...hiddenLink, title: 'Уточнённая инструкция', version: smart.version};
  const same404 = async (method: string, restricted: string, missing: string, body?: unknown) => {
    const actual = await f.request(f.member, restricted, method, body);
    const expected = await f.request(f.member, missing, method, body);
    const message = method + ' ' + restricted;
    assert.equal(actual.status, 404, message);
    assert.equal(expected.status, 404, method + ' ' + missing);
    assert.equal(await actual.text(), await expected.text(), message);
  };
  for (const suffix of ['/history', '/external-links', '/remote-links', '/external-links/' + smart.id, '/remote-links/' + remote.id]) {
    await same404('GET', hiddenPath + suffix, missingPath + suffix);
  }
  await same404('POST', hiddenPath + '/external-links', missingPath + '/external-links', hiddenLink);
  await same404('POST', hiddenPath + '/remote-links', missingPath + '/remote-links', remoteInput);
  const version = '?version=' + smart.version;
  const externalOnVisible = visiblePath + '/external-links/';
  const remoteOnVisible = visiblePath + '/remote-links/';
  await same404('GET', externalOnVisible + smart.id, externalOnVisible + randomUUID());
  await same404('GET', remoteOnVisible + remote.id, remoteOnVisible + randomUUID());
  await same404('PUT', externalOnVisible + smart.id, externalOnVisible + randomUUID(), update);
  await same404('PUT', remoteOnVisible + remote.id, remoteOnVisible + randomUUID(), remoteInput);
  await same404('DELETE', externalOnVisible + smart.id + version, externalOnVisible + randomUUID() + version);
  await same404('DELETE', remoteOnVisible + remote.id, remoteOnVisible + randomUUID());
  await same404('DELETE', visiblePath + '/remote-links?' + new URLSearchParams({globalId}),
    visiblePath + '/remote-links?' + new URLSearchParams({globalId: randomUUID()}));
  await rejected(await f.request(f.member, externalOnVisible + 'invalid-id'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, remoteOnVisible + 'invalid-id'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, externalOnVisible + 'invalid-id', 'PUT', update), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, remoteOnVisible + 'invalid-id', 'PUT', remoteInput), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, externalOnVisible + 'invalid-id' + version, 'DELETE'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, remoteOnVisible + 'invalid-id', 'DELETE'), 400, 'INVALID_INPUT');

  const search = async (actor: typeof f.member, q: string) => {
    const result = await response<{items: {key: string}[]; count: number}>(
      await f.request(actor, '/query/search?' + new URLSearchParams({q})), 200);
    return {keys: result.items.map(item => item.key), count: result.count};
  };
  for (const q of [
    'issue in issuesWithRemoteLinksByGlobalId("' + globalId + '")',
    'issue in issuesWithRemoteLinksByGlobalId("' + hiddenLink.url + '")',
    'project = SHIP AND externalLinkCount > 0',
    'project = SHIP AND linkedPageCount > 0',
  ]) {
    assert.deepEqual(await search(f.member, q), {keys: [], count: 0}, q);
    assert.deepEqual(await search(f.admin, q), {keys: [hidden.key], count: 1}, q);
  }
  assert.deepEqual(await search(f.member, 'project = SHIP ORDER BY externalLinkCount DESC'), {keys: [visible.key], count: 1});
  assert.equal((await response<Link>(await f.request(f.admin, hiddenPath + '/external-links/' + smart.id), 200)).id, smart.id);
  assert.equal((await response<{id: string}>(await f.request(f.admin, hiddenPath + '/remote-links/' + remote.id), 200)).id, remote.id);
});
