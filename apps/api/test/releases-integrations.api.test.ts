import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Issue } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';
import { subscribe, until, webhookReceiver, withWebhookEnv } from './fixtures/webhooks';

test('release administration honors token scopes and produces a safe, committed audit event', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/versions';
  type DocumentedRoute = {responses: Record<string, {content: {'application/json': {schema: {properties: object}}}}>;
    'x-token-scopes': string[]};
  const spec = await response<{paths: Record<string, {post: DocumentedRoute; get: DocumentedRoute}>}>(
    await f.request(f.admin, '/openapi.json'), 200,
  );
  const routes = '/projects/{projectId}/versions/';
  assert.ok('released' in spec.paths[routes + '{versionId}/release']!.post.responses['200']!.content['application/json'].schema.properties);
  assert.ok('transferId' in spec.paths[routes + '{versionId}/release']!.post.responses['202']!.content['application/json'].schema.properties);
  assert.deepEqual(spec.paths[routes + 'transfers/{transferId}']!.get['x-token-scopes'], ['project:admin', 'project:releases']);
  const token = async (scope: string) => (await response<{secret: string}>(await f.request(f.admin, '/profile/tokens', 'POST', {
    name: 'Проверка области ' + scope, scopes: [scope],
  }), 201)).secret;
  const read = await token('read');
  const edit = await token('write');
  const admin = await token('project:admin');
  const send = (secret: string, method: string, relative = '', body?: object) => fetch(f.base + path + relative, {
    method, headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
    body: body && JSON.stringify(body),
  });
  await response(await send(read, 'GET'), 200);
  await rejected(await send(read, 'POST', '', {name: 'Выпуск 41'}), 403, 'FORBIDDEN');
  await rejected(await send(edit, 'POST', '', {name: 'Выпуск 41'}), 403, 'FORBIDDEN');
  const marker = 'Внутреннее описание, не входящее в запись аудита';
  const version = await response<{id: string}>(await send(admin, 'POST', '', {name: 'Выпуск 41', description: marker}), 201);
  await response(await send(admin, 'POST', '/' + version.id + '/release', {}), 200);
  const audit = await f.db.pool.query(
    "SELECT action,project_id,object_id,route,object_name FROM audit_entries WHERE action='releases.manage' ORDER BY at",
  );
  assert.deepEqual(audit.rows.map(({object_id}) => object_id), [version.id, version.id]);
  assert.ok(audit.rows.every(({project_id}) => project_id === f.main.id));
  assert.ok(!JSON.stringify(audit.rows).includes(marker));
});

test('webhooks project one release object and issue-version changes without raw history snapshots', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const hook = await webhookReceiver(t, ({reply}) => { reply.writeHead(204).end(); });
  await subscribe(f, hook.url, {events: ['releases.changed', 'issue.updated']});
  const path = '/projects/' + f.main.id + '/versions';
  const version = await response<{id: string}>(await f.request(f.admin, path, 'POST', {name: 'Передача заказов перевозчику'}), 201);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Обновить адрес пункта выдачи'}), 201);
  await response(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {extensions: {fixVersions: [version.id]}}), 200);
  await response(await f.request(f.admin, path + '/' + version.id + '/release', 'POST', {}), 200);
  const published = await until(() => hook.requests.find(({body}) =>
    body.event === 'releases.changed' && body.objects.some(object => 'operation' in object && object.operation === 'release')),
  'release webhook was not sent');
  assert.deepEqual(published.body.objects, [{kind: 'release', id: version.id, projectId: f.main.id, operation: 'release'}]);
  const update = await until(() => hook.requests.find(({body}) => body.event === 'issue.updated'), 'issue update webhook was not sent');
  const [object] = update.body.objects;
  assert.equal(object?.kind, 'issue');
  assert.deepEqual(object.fields?.fixVersions, [version.id]);
  assert.deepEqual(object.changes?.find(({field}) => field === 'fixVersions'), {field: 'fixVersions', before: [], after: [version.id]});
});
