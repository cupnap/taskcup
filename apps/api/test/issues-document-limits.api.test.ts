import assert from 'node:assert/strict';
import { test } from 'node:test';
import { documentLimits, requestLimits, type Issue, type IssueComment } from '@taskcup/shared';
import { authenticatedDocumentBodyKey } from '../src/core/api-schema';
import { nativeRestPrefix } from '../src/core/rest-api';
import { apiRoutePatterns } from '../src/core/route-patterns';
import { issueFixture, rejected, response } from './issues-fixture';

const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content});
const p = (...content: unknown[]) => ({type: 'paragraph', content});
const text = (value: string) => ({type: 'text', text: value});
const cell = (value: string, colspan?: number) => ({type: 'tableCell', ...(colspan ? {attrs: {colspan}} : {}), content: [p(text(value))]});
const row = (...cells: unknown[]) => ({type: 'tableRow', content: cells});
const inventory = doc({type: 'table', content: Array.from({length: 300}, (_, index) =>
  row(cell('Паллета ' + (index + 1)), cell('Рампа 2'), cell('Сверено')))});
const marks = [{type: 'link', attrs: {href: 'https://example.test/' + 'path/'.repeat(400)}}];
const links = (count: number) => doc(...Array.from({length: count}, (_, index) => p({type: 'text', text: 'ссылка ' + index, marks})));

test('a 300 row inventory table that passes shared validation is saved by the API', async (t) => {
  const f = await issueFixture(t);
  assert.ok(Buffer.byteLength(JSON.stringify(inventory)) > 100 * 1024);
  const created = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Опись паллет', description: inventory}), 201);
  assert.match(created.description, /\| Паллета 300 \| Рампа 2 \| Сверено \|/);
  const comment = await response<IssueComment>(
    await f.request(f.admin, '/issues/' + created.key + '/comments', 'POST', {body: inventory}), 201);
  assert.equal(comment.bodyDocument.content.length, 1);
});

test('document-capable routes accept document-sized JSON while adjacent routes retain the standard limit', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const authenticatedWrites = apiRoutePatterns(f.app, handler => Reflect.hasMetadata(authenticatedDocumentBodyKey, handler), 'i');
  type Operation = {requestBody?: {content: Record<string, {schema: unknown}>}};
  const {paths} = await response<{paths: Record<string, Record<string, Operation>>}>(await fetch(f.base + '/openapi.json'), 200);
  // An incomplete JSON body distinguishes the size check from a later parse
  // error, including on routes whose valid input requires a particular board.
  const body = '{"опись":"' + 'Я'.repeat(60000);
  // Jira-compatible REST resources are served from the site root, not under /api.
  const send = (method: string, path: string, authenticated = false) => fetch((path.startsWith('/rest/') ? f.base.replace(/\/api$/, '') : f.base) + path, {
    method, body, headers: {'content-type': 'application/json; charset=utf-8', ...(authenticated ? {
      cookie: f.admin.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1',
    } : {})},
  });
  const routes = Object.entries(paths).flatMap(([path, operations]) => Object.entries(operations).flatMap(([method, operation]) => {
    const schema = operation.requestBody?.content['application/json']?.schema;
    return schema && /"#\/components\/schemas\/(?:RichDocument|AdfDocument)"/u.test(JSON.stringify(schema)) ? [{method, path}] : [];
  }));
  assert.ok(routes.some(({path}) => path === '/boards/{boardId}/move'));
  for (const {method, path} of routes) {
    const url = path.replace(/\{[^}]+\}/g, f.main.id);
    const nativePath = url.startsWith(nativeRestPrefix + '/') ? url.slice(nativeRestPrefix.length) : url;
    const expressPath = nativePath.startsWith('/rest/') ? nativePath : '/api' + nativePath;
    const verb = method.toUpperCase();
    // Both dashboard URLs use the same authenticated body parser.
    const res = await send(verb, url + '/?format=json', authenticatedWrites.get(verb)?.test(expressPath));
    assert.equal(res.status, 400, method + ' ' + path);
    await rejected(res, 400, 'INVALID_INPUT');
  }
  await rejected(await send('POST', '/issues/SHIP-1/comments/captcha'), 413, 'PAYLOAD_TOO_LARGE');
  await rejected(await send('PUT', '/issues/SHIP-1/comments'), 413, 'PAYLOAD_TOO_LARGE');
});

test('a document with null content is rejected and keeps the description and its version', async (t) => {
  const f = await issueFixture(t);
  const created = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Проверка контракта', description: 'Сверить рейс 34'}), 201);
  for (const content of [null, undefined, 'Сверить рейс 34', {}]) {
    await rejected(await f.request(f.admin, '/issues/' + created.key, 'PATCH', {
      description: {type: 'doc', version: 1, ...(content === undefined ? {} : {content})}, descriptionVersion: created.descriptionVersion,
    }), 400, 'INVALID_INPUT');
  }
  await rejected(await f.request(f.admin, '/issues/' + created.key + '/comments', 'POST', {body: {type: 'doc', version: 1, content: null}}), 400, 'INVALID_INPUT');
  const read = await response<Issue>(await f.request(f.admin, '/issues/' + created.key), 200);
  assert.equal(read.description, 'Сверить рейс 34');
  assert.equal(read.descriptionVersion, created.descriptionVersion);
});

test('documents past the size limit get a validation error, larger bodies a size error, never a 500', async (t) => {
  const f = await issueFixture(t);
  const heavy = links(280);
  const size = Buffer.byteLength(JSON.stringify(heavy));
  assert.ok(size > documentLimits.maxBytes && size < requestLimits.jsonBytes);
  await rejected(await f.request(f.admin, f.list, 'POST', {title: 'Слишком много ссылок', description: heavy}), 400, 'INVALID_INPUT');
  const under = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Ссылки поставщиков', description: links(200)}), 201);
  assert.equal(under.descriptionDocument.content.length, 200);
  const oversized = JSON.stringify({title: 'Огромный запрос', description: doc(p(text('я'.repeat(100))))}).replace('"title"', '"padding":"' + 'я'.repeat(requestLimits.jsonBytes / 2) + '","title"');
  const res = await fetch(f.base + f.list, {
    method: 'POST', body: oversized,
    headers: {cookie: f.admin.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'},
  });
  await rejected(res, 413, 'PAYLOAD_TOO_LARGE');
});

test('tables whose padded area would exceed the limit are rejected before rendering', async (t) => {
  const f = await issueFixture(t);
  const header = row(...Array.from({length: 2}, () => cell('Зона', 50)));
  const area = doc({type: 'table', content: [header, ...Array.from({length: 1500}, (_, index) => row(cell('Ряд ' + index)))]});
  const wide = doc({type: 'table', content: [row(...Array.from({length: 3}, () => cell('Колонка', 50)))]});
  for (const description of [area, wide]) {
    const started = performance.now();
    await rejected(await f.request(f.admin, f.list, 'POST', {title: 'Широкая таблица', description}), 400, 'INVALID_INPUT');
    assert.ok(performance.now() - started < 2000);
  }
});

test('the full text limit across multiple paragraphs saves without counting projection separators', async (t) => {
  const f = await issueFixture(t);
  const block = 'Сверили упаковку. '.repeat(62).slice(0, 1000);
  const blocks = Array.from({length: Math.floor(documentLimits.maxText / 1000)}, () => block);
  const description = doc(...[...blocks, block.slice(0, documentLimits.maxText % 1000)].map(part => p(text(part))));
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Акт приёмки', description}), 201);
  assert.deepEqual(issue.descriptionDocument, description);
  const comments = '/issues/' + issue.key + '/comments';
  await response(await f.request(f.member, comments, 'POST', {body: description}), 201);
  const over = doc(...description.content, p(text('Я')));
  await rejected(await f.request(f.member, comments, 'POST', {body: over}), 400, 'INVALID_INPUT');
});
