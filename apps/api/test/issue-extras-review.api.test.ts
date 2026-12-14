import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue, IssueOptions, IssueVotes, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('resolved issues reject voting and withdrawing a vote, then allow both after reopening', async (t) => {
  const {db, request, member, viewer, outsider, list, options} = await issueFixture(t);
  const config = await response<IssueOptions>(await request(member, options), 200);
  const done = config.statuses.find(({category}) => category === 'done')!.id;
  const issue = await response<Issue>(await request(member, list, 'POST', {title: 'Сверить накладные за ноябрь'}), 201);
  const path = '/issues/' + issue.key;
  const votes = path + '/votes';
  assert.equal((await response<IssueVotes>(await request(viewer, votes, 'PUT'), 200)).count, 1);
  const resolved = await response<Issue>(await request(member, path, 'PATCH', {statusId: done}), 200);
  assert.ok(resolved.resolvedAt);
  for (const method of ['PUT', 'DELETE']) {
    await rejected(await request(viewer, votes, method), 409, 'ISSUE_VOTING_CLOSED');
    await rejected(await request(outsider, votes, method), 404, 'NOT_FOUND');
    await rejected(await request(viewer, votes, method, {userId: 'invalid'}), 400, 'INVALID_INPUT');
  }
  assert.equal((await response<IssueVotes>(await request(viewer, votes), 200)).voted, true);
  await response(await request(member, path, 'PATCH', {statusId: issue.status.id}), 200);
  assert.equal((await response<IssueVotes>(await request(viewer, votes, 'DELETE'), 200)).count, 0);
  assert.equal((await response<IssueVotes>(await request(viewer, votes, 'PUT'), 200)).count, 1);
  const resolution = config.resolutions?.find(({isDefault}) => isDefault);
  assert.ok(resolution);
  await db.pool.query('UPDATE issues SET resolution_id=$2 WHERE id=$1', [issue.id, resolution.id]);
  const withResolution = await response<Issue>(await request(viewer, path), 200);
  assert.equal(withResolution.resolvedAt, null);
  assert.equal(withResolution.resolution?.id, resolution.id);
  await rejected(await request(viewer, votes, 'DELETE'), 409, 'ISSUE_VOTING_CLOSED');
});

test('repeated flags append distinct comments exactly once per flag cycle', async (t) => {
  const {request, member, viewer, list} = await issueFixture(t);
  const issue = await response<Issue>(await request(member, list, 'POST', {title: 'Нет доступа на склад'}), 201);
  const path = '/issues/' + issue.key;
  const first = 'Охрана ещё не получила список';
  const second = 'Смена началась, допуска по-прежнему нет';
  await response(await request(member, path + '/flag', 'PUT', {comment: first}), 200);
  for (const result of await Promise.all([second, second, first].map(comment =>
    request(member, path + '/flag', 'PUT', {comment})))) await response(result, 200);
  await rejected(await request(viewer, path + '/flag', 'PUT', {comment: 'Нет прав на флаг'}), 403, 'FORBIDDEN');
  await rejected(await request(member, path + '/flag', 'PUT', {comment: 10}), 400, 'INVALID_INPUT');
  const comments = async () => (await response<Page<{body: string}>>(await request(member, path + '/comments'), 200))
    .items.map(({body}) => body).sort();
  assert.deepEqual(await comments(), [first, second].sort());
  await response(await request(member, path + '/flag', 'DELETE'), 200);
  await response(await request(member, path + '/flag', 'PUT', {comment: first}), 200);
  assert.deepEqual(await comments(), [first, first, second].sort());
});

test('issue property byte and item limits reject overflow and allow updates and removal', async (t) => {
  const {request, member, viewer, list} = await issueFixture(t);
  const issue = await response<Issue>(await request(member, list, 'POST', {title: 'Проверить архив сертификатов'}), 201);
  const path = '/issues/' + issue.key + '/properties/';
  const value = {описание: 'Я'.repeat(15_000)};
  for (let i = 0; i < 34; i++) await response(await request(member, path + i, 'PUT', value), 201);
  await rejected(await request(member, path + 'bytes', 'PUT', value), 409, 'ISSUE_PROPERTY_BYTES_LIMIT');
  for (let i = 34; i < 99; i++) await response(await request(member, path + i, 'PUT', i), 201);
  await rejected(await request(member, path + '34', 'PUT', value), 409, 'ISSUE_PROPERTY_BYTES_LIMIT');
  assert.deepEqual(await response(await request(member, path + '34'), 200), {key: '34', value: 34});
  const results = await Promise.all(['первый', 'второй'].map(name => request(member, path + name, 'PUT', 0)));
  assert.deepEqual(results.map(({status}) => status).sort(), [201, 409]);
  await rejected(results.find(({status}) => status === 409)!, 409, 'ISSUE_PROPERTY_LIMIT');
  await response(await request(member, path + '0', 'PUT', null), 200);
  await rejected(await request(viewer, path + '0', 'PUT', {}), 403, 'FORBIDDEN');
  await response(await request(member, path + '1', 'DELETE'), 204);
  await response(await request(member, path + 'replacement', 'PUT', value), 201);
});

test('remote link quota serializes new links and preserves updates by global ID', async (t) => {
  const {request, member, list} = await issueFixture(t);
  const issue = await response<Issue>(await request(member, list, 'POST', {title: 'Проверить внешние накладные'}), 201);
  const path = '/issues/' + issue.key + '/remote-links';
  const link = (i: number, title = 'Накладная № ' + i) => ({
    globalId: 'manifest-' + i, object: {url: 'https://carrier.example.test/' + i, title},
  });
  for (let i = 0; i < 99; i++) await response(await request(member, path, 'POST', link(i)), 201);
  const results = await Promise.all([99, 100].map(i => request(member, path, 'POST', link(i))));
  assert.deepEqual(results.map(({status}) => status).sort(), [201, 409]);
  await rejected(results.find(({status}) => status === 409)!, 409, 'ISSUE_REMOTE_LINK_LIMIT');
  const updates = await Promise.all(Array.from({length: 8}, (_, revision) =>
    request(member, path, 'POST', link(0, 'Редакция накладной ' + revision))));
  const [updated, ...others] = await Promise.all(updates.map(res => response<{id: string}>(res, 200)));
  assert.ok(updated);
  assert.ok(others.every(({id}) => id === updated.id));
  await response(await request(member, path + '/' + updated.id, 'DELETE'), 204);
  await response(await request(member, path, 'POST', link(101)), 201);
});

test('reviewed raw property and link inputs keep typed errors and literal JSON keys', async (t) => {
  const {base, request, member, viewer, list} = await issueFixture(t);
  const issue = await response<Issue>(await request(member, list, 'POST', {title: 'Проверить реестр источников'}), 201);
  const path = '/issues/' + issue.key;
  const property = path + '/properties';
  const raw = (key: string, body: string) => fetch(base + property + '/' + key, {
    method: 'PUT',
    headers: {cookie: member.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'},
    body,
  });
  await rejected(await raw('large', JSON.stringify({value: 'я'.repeat(75_000)})), 413, 'PAYLOAD_TOO_LARGE');
  await rejected(await raw('deep', '['.repeat(40_000) + ']'.repeat(40_000)), 400, 'INVALID_INPUT');
  const json = '{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}}}';
  await response(await raw('__proto__', json), 201);
  assert.deepEqual(await response(await request(viewer, property + '/__proto__'), 200), {
    key: '__proto__', value: JSON.parse(json),
  });
  assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false);
  for (const key of ['a/b', 'ключ с пробелом', '😀']) {
    const route = property + '/' + encodeURIComponent(key);
    await response(await request(member, route, 'PUT', 1), 201);
    assert.deepEqual(await response(await request(viewer, route), 200), {key, value: 1});
  }
  for (const key of [' ', 'x'.repeat(256)]) {
    await rejected(await request(member, property + '/' + encodeURIComponent(key), 'PUT', 1), 400, 'INVALID_INPUT');
  }
  for (const url of ['javascript:alert(1)', 'data:text/html,x', 'vbscript:x', '//vendor.test/x', 'https://user:p@vendor.test']) {
    await rejected(await request(member, path + '/remote-links', 'POST',
      {object: {url, title: 'Накладная'}}), 400, 'INVALID_INPUT');
  }
  await response(await request(member, path + '/remote-links', 'POST',
    {object: {url: 'HTTPS://vendor.test', title: 'Накладная'}}), 201);
});

test('TQL rejects full-text matching and sorting for unindexed issue property paths', async (t) => {
  const {request, viewer} = await issueFixture(t);
  const path = 'issue.property[receiving].dock.gates';
  for (const q of ['ORDER BY ' + path, path + ' ~ "abc"', path + ' !~ "abc"']) {
    const res = await request(viewer, '/query/search?' + new URLSearchParams({q}));
    const {error} = await response<{error: {code: string; message: string}}>(res, 400);
    assert.equal(error.code, 'TQL_INVALID');
    assert.match(error.message, /индекс|index/i);
  }
});

test('changing the issue type clears stored epic metadata from details and TQL', async (t) => {
  const {db, request, member, list, options} = await issueFixture(t);
  const {types} = await response<IssueOptions>(await request(member, options), 200);
  const epic = types.find(type => type.epic)!;
  const task = types.find(type => !type.epic && !type.subtask)!;
  const issue = await response<Issue>(await request(member, list, 'POST', {
    title: 'Согласовать график ночной смены', typeId: epic.id,
    extensions: {epicName: 'График склада', epicColor: '#112233', epicStatus: 'todo'},
  }), 201);
  const search = '/query/search?' + new URLSearchParams({q: '"Epic Name" = "График склада" ORDER BY "Epic Name"'});
  assert.deepEqual((await response<Page<Issue>>(await request(member, search), 200)).items.map(({key}) => key), [issue.key]);
  const path = '/issues/' + issue.key;
  const changed = await response<Issue>(await request(member, path, 'PATCH', {typeId: task.id}), 200);
  assert.deepEqual(changed.extensions, {attachments: 0, creator: {id: member.id, name: 'Ведущий Карандашей'}, team: null});
  assert.deepEqual((await db.pool.query(
    'SELECT epic_name,epic_color,epic_status FROM issues WHERE id=$1', [issue.id],
  )).rows, [{epic_name: null, epic_color: null, epic_status: null}]);
  assert.deepEqual((await response<Page<Issue>>(await request(member, search), 200)).items, []);
});

test('OpenAPI describes voting and quota conflicts alongside successful responses', async (t) => {
  const {base} = await issueFixture(t);
  type Operations = Record<string, {responses: Record<string, {
    content?: {'application/json': {schema: {$ref?: string}}};
  }> }>;
  const spec = await response<{paths: Record<string, Operations>}>(await fetch(base + '/openapi.json'), 200);
  for (const [path, method, success] of [
    ['/issues/{issueKey}/votes', 'put', ['200']],
    ['/issues/{issueKey}/votes', 'delete', ['200']],
    ['/issues/{issueKey}/properties/{propertyKey}', 'put', ['200', '201']],
    ['/issues/{issueKey}/remote-links', 'post', ['200', '201']],
  ] as const) {
    const responses = spec.paths[path]?.[method]?.responses;
    for (const status of success) assert.ok(responses?.[status]);
    assert.equal(responses?.[409]?.content?.['application/json'].schema.$ref, '#/components/schemas/Error');
  }
});
