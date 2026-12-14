import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Issue, IssueComment } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const lines = [
  'Пломба № 4471 на фуре А 123 ВС 77 цела, акт подписан водителем.',
  'Паллеты 3, 8 и 14 переупаковать до отгрузки в Подольск-Южный.',
];

async function commented(f: Fixture, author = f.admin, title = 'Приёмка фуры из Казани') {
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title}), 201);
  const path = '/issues/' + issue.key + '/comments';
  const comment = await response<IssueComment>(await f.request(author, path, 'POST', {body: lines.join('\n\n')}), 201);
  return {issue, path, comment, url: path + '/' + comment.id};
}

async function stored(f: Fixture, id: string) {
  const {rows: [row]} = await f.db.pool.query<{body: string; version: number; editedAt: Date | null}>(
    'SELECT body,body_version AS version,edited_at AS "editedAt" FROM issue_comments WHERE id=$1', [id]);
  return row;
}

test('a stale comment edit from a second tab is rejected and the first edit survives', async (t) => {
  const f = await issueFixture(t);
  const {comment, url} = await commented(f);
  assert.equal(comment.version, 1);
  const first = lines[0] + ' Фото приложено.\n\n' + lines[1];
  const second = lines[0] + '\n\n' + lines[1] + ' Ответственный — смена Б.';
  const saved = await response<IssueComment>(await f.request(f.admin, url, 'PATCH', {body: first, version: 1}), 200);
  assert.equal(saved.version, 2);
  assert.equal(saved.body, first);
  const {error} = await response<{error: {code: string; message: string}}>(
    await f.request(f.admin, url, 'PATCH', {body: second, version: 1}), 409);
  assert.equal(error.code, 'CONFLICT');
  assert.match(error.message, /комментарий изменился/i);
  const read = await response<IssueComment>(await f.request(f.viewer, url), 200);
  assert.equal(read.body, first);
  assert.equal(read.version, 2);
  assert.equal((await stored(f, comment.id))!.version, 2);
  const retried = await response<IssueComment>(await f.request(f.admin, url, 'PATCH', {body: second, version: 2}), 200);
  assert.equal(retried.version, 3);
});

test('comment edits require a valid version and leave the comment untouched on garbage', async (t) => {
  const f = await issueFixture(t);
  const {comment, url} = await commented(f);
  for (const version of ['1', 0, -1, 2 ** 31, 1.5, null, true, [1], {value: 1}]) {
    await rejected(await f.request(f.admin, url, 'PATCH', {body: 'Мусорная версия ' + JSON.stringify(version), version}), 400, 'INVALID_INPUT');
  }
  await rejected(await f.request(f.admin, url, 'PATCH', {body: 'Правка без версии'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, url, 'PATCH', {version: 1}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, url, 'PATCH', {body: 'Лишнее поле', version: 1, force: true}), 400, 'INVALID_INPUT');
  const row = await stored(f, comment.id);
  assert.deepEqual(row, {body: lines.join('\n\n'), version: 1, editedAt: null});
  await rejected(await f.request(f.admin, url, 'PATCH', {body: 'Слишком новая версия', version: 2147483647}), 409, 'CONFLICT');
});

test('hidden issues and comments of another issue answer 404 with a version', async (t) => {
  const f = await issueFixture(t);
  const {url, comment} = await commented(f);
  const other = await commented(f, f.admin, 'Возврат брака');
  await rejected(await f.request(f.outsider, url, 'PATCH', {body: 'Посторонний', version: 1}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, other.path + '/' + comment.id, 'PATCH', {body: 'Не та задача', version: 1}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, other.path + '/' + randomUUID(), 'PATCH', {body: 'Нет такого', version: 1}), 404, 'NOT_FOUND');
  assert.equal((await stored(f, comment.id))!.version, 1);
});

test('own and any comment edit permissions are enforced before the version check', async (t) => {
  const f = await issueFixture(t);
  const byAdmin = await commented(f);
  const byMember = await commented(f, f.member, 'Сверка остатков');
  await rejected(await f.request(f.member, byAdmin.url, 'PATCH', {body: 'Чужая правка', version: 1}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, byAdmin.url, 'PATCH', {body: 'Чужая правка', version: 7}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.viewer, byMember.url, 'PATCH', {body: 'Читатель правит', version: 1}), 403, 'FORBIDDEN');
  const own = await response<IssueComment>(await f.request(f.member, byMember.url, 'PATCH', {body: 'Сверено с журналом', version: 1}), 200);
  assert.equal(own.version, 2);
  const moderated = await response<IssueComment>(await f.request(f.admin, byMember.url, 'PATCH', {body: 'Сверено с журналом выдачи', version: 2}), 200);
  assert.deepEqual([moderated.version, moderated.authorId, moderated.body], [3, f.member.id, 'Сверено с журналом выдачи']);
  assert.equal((await stored(f, byAdmin.comment.id))!.version, 1);
});

test('a deleted comment answers 404 to both stale and current saves', async (t) => {
  const f = await issueFixture(t);
  const {url} = await commented(f);
  await response(await f.request(f.admin, url, 'PATCH', {body: 'Первая правка', version: 1}), 200);
  await response(await f.request(f.admin, url, 'DELETE'), 204);
  await rejected(await f.request(f.admin, url, 'PATCH', {body: 'Устаревшая вкладка', version: 1}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, url, 'PATCH', {body: 'Актуальная вкладка', version: 2}), 404, 'NOT_FOUND');
});

test('saving an unchanged comment keeps its text, version, edit mark and publishes nothing', async (t) => {
  const f = await issueFixture(t);
  const {issue, comment, url} = await commented(f);
  const same = await response<IssueComment>(await f.request(f.admin, url, 'PATCH', {body: lines.join('\n\n'), version: 1}), 200);
  assert.deepEqual([same.version, same.editedAt, same.body], [1, null, lines.join('\n\n')]);
  assert.deepEqual(await stored(f, comment.id), {body: lines.join('\n\n'), version: 1, editedAt: null});
  const {rows} = await f.db.pool.query(
    "SELECT 1 FROM outbox_events WHERE type='issue.comment.edited' AND payload->>'issueId'=$1", [issue.id]);
  assert.equal(rows.length, 0);
});

test('two concurrent saves on the same version produce exactly one success and one conflict', async (t) => {
  const f = await issueFixture(t);
  const {comment, url} = await commented(f);
  const edits = ['Вкладка 1: ' + lines[0], 'Вкладка 2: ' + lines[1]];
  const results = await Promise.all(edits.map((body) => f.request(f.admin, url, 'PATCH', {body, version: 1})));
  const statuses = results.map(({status}) => status).sort();
  assert.deepEqual(statuses, [200, 409]);
  const winner = edits[results.findIndex(({status}) => status === 200)];
  const conflict = await results.find(({status}) => status === 409)!.json() as {error: {code: string}};
  assert.equal(conflict.error.code, 'CONFLICT');
  assert.deepEqual(await stored(f, comment.id).then((row) => [row!.body, row!.version]), [winner, 2]);
});

test('the OpenAPI document publishes the required comment version', async (t) => {
  const f = await issueFixture(t);
  type Schema = {properties: Record<string, {type?: string; minimum?: number; maximum?: number; description?: string}>; required: string[]};
  const spec = await response<{paths: Record<string, {patch: {requestBody: {content: {'application/json': {schema: Schema}}}}}>}>(
    await f.request(f.admin, '/openapi.json'), 200);
  const schema = spec.paths['/issues/{issueKey}/comments/{commentId}']!.patch.requestBody.content['application/json'].schema;
  assert.deepEqual(schema.required.sort(), ['body', 'version']);
  assert.equal(schema.properties.version!.type, 'integer');
  assert.equal(schema.properties.version!.minimum, 1);
  assert.equal(schema.properties.version!.maximum, 2147483647);
  assert.match(schema.properties.version!.description!, /409/);
});
