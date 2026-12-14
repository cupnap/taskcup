import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {CustomFieldDefinition, Issue, WebhookDelivery, WebhookDeliveryDetail} from '@taskcup/shared';
import {deliveries, subscribe, until, webhookPath, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';
import {issueFixture, rejected, response} from './issues-fixture';

test('public field events carry configuration IDs and journal redaction follows the current scheme', async (t) => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const receiver = await webhookReceiver(t, ({reply}) => reply.writeHead(200).end('Принято'));
  const sub = await subscribe(f, receiver.url, {
    events: ['customfields.context.changed', 'customfields.configuration.changed', 'issue.updated'],
  });
  const fields = '/projects/' + f.main.id + '/custom-fields';
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
    name: 'Условие договора', kind: 'text',
  }), 201);
  const note = 'Оплата после сверки документов';
  const context = await response<{id: string}>(await f.request(f.admin, fields + '/' + field.id + '/contexts', 'POST', {
    name: 'Порядок расчёта', defaultValue: note,
  }), 201);
  const created = await until(() => receiver.requests.find(({body}) => body.event === 'customfields.context.changed'), 'field context webhook');
  assert.equal(created.body.actor?.id, f.admin.id);
  assert.deepEqual(created.body.objects, [{
    kind: 'custom-field-context', id: context.id, fieldId: field.id, projectId: f.main.id, operation: 'created',
  }]);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Сверка закупок'}), 201);
  const mark = 'Платёж по графику';
  await response(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {
    extensions: {customFields: {[field.id]: mark}},
  }), 200);
  const sent = await until(() => receiver.requests.find(({body}) => body.event === 'issue.updated'), 'visible field update webhook');
  assert.ok(JSON.stringify(sent.body).includes(mark));

  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  const configuration = await response<{id: string}>(await f.request(f.outsider, '/custom-fields/configurations', 'POST', {
    name: 'Расчёты с ограниченным доступом', rules: [{fieldId: field.id, hidden: true}],
  }), 201);
  const scheme = await response<{id: string}>(await f.request(f.outsider, '/custom-fields/schemes', 'POST', {
    name: 'Условия контрагентов', defaultConfigurationId: configuration.id,
  }), 201);
  await response(await f.request(f.outsider, fields + '/scheme', 'PUT', {schemeId: scheme.id}), 200);
  const assignment = await until(() => receiver.requests.find(({body}) => body.event === 'customfields.configuration.changed'), 'scheme assignment webhook');
  assert.deepEqual(assignment.body.objects, [{
    kind: 'custom-field-configuration', id: scheme.id, schemeId: scheme.id, projectId: f.main.id, operation: 'assigned',
  }]);
  const delivery = await until(async () =>
    (await deliveries(f, sub.id)).find((row) => row.event_id === sent.body.id && row.status === 'delivered'), 'finished delivery');
  const journal = webhookPath(f) + '/' + sub.id + '/deliveries';
  const stored = await response<WebhookDeliveryDetail>(await f.request(f.admin, journal + '/' + delivery.id), 200);
  assert.ok(!JSON.stringify(stored).includes(mark));
  assert.ok(!JSON.stringify(stored).includes(note));
  const replay = await response<WebhookDelivery>(await f.request(f.admin, journal + '/' + delivery.id + '/retry', 'POST', {}), 201);
  const sentAgain = await until(() => receiver.requests.slice(2).find(({body}) => body.id === sent.body.id), 'field replay');
  assert.ok(replay.replayOf);
  assert.ok(!JSON.stringify(sentAgain.body).includes(field.id));

  await rejected(await f.request(f.viewer, fields + '/scheme'), 403, 'FORBIDDEN');
});

test('configuration and context APIs document and enforce their scoped tokens', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const token = async (scope: string) =>
    (await response<{secret: string}>(await f.request(f.admin, '/profile/tokens', 'POST', {
      name: 'Синхронизация конфигурации полей', scopes: [scope],
    }), 201)).secret;
  const request = (secret: string, path: string) => fetch(f.base + path, {headers: {authorization: 'Bearer ' + secret}});
  const read = await token('read');
  const project = await token('project:admin');
  const system = await token('system:admin');
  const assignment = '/projects/' + f.main.id + '/custom-fields/scheme';
  const configurations = '/custom-fields/configurations';
  const assign = (secret: string) => fetch(f.base + assignment, {
    method: 'PUT', headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
    body: JSON.stringify({schemeId: null}),
  });
  await rejected(await request(read, assignment), 403, 'FORBIDDEN');
  await rejected(await request(project, configurations), 403, 'FORBIDDEN');
  await response(await request(project, assignment), 200);
  await response(await request(system, configurations), 200);
  await rejected(await assign(project), 403, 'FORBIDDEN');
  assert.deepEqual(await response(await assign(system), 200), {schemeId: null, schemeName: null});
  type Operation = {'x-token-scopes': string[]; responses: Record<string, unknown>};
  const spec = await response<{paths: Record<string, Record<string, Operation>>}>(await f.request(f.admin, '/openapi.json'), 200);
  assert.deepEqual(spec.paths['/custom-fields/configurations']?.post?.['x-token-scopes'], ['system:admin']);
  assert.deepEqual(spec.paths['/projects/{projectId}/custom-fields/scheme']?.put?.['x-token-scopes'], ['system:admin']);
  assert.ok(spec.paths['/projects/{projectId}/custom-fields/{projectFieldId}/contexts']?.post?.responses['201']);
});

test('a field transfer emits one public change after migration without publishing issue or option details', async (t) => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const receiver = await webhookReceiver(t, ({reply}) => reply.writeHead(200).end());
  const sub = await subscribe(f, receiver.url, {events:['customfields.definition.changed']});
  const fields = '/projects/' + f.main.id + '/custom-fields';
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
    name:'Маршрут доставки', kind:'select', options:['Ограниченный маршрут','Открытый маршрут'],
  }), 201);
  await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title:'Передать ограниченную посылку', extensions:{customFields:{[field.id]:field.options[0]!.id}},
  }), 201);
  await response(await f.request(f.admin, fields + '/' + field.id + '/transfers', 'POST', {
    operation:'delete-option',optionId:field.options[0]!.id,targetId:field.options[1]!.id,
  }), 202);
  const sent = await until(() => receiver.requests.find(({body}) => body.event === 'customfields.definition.changed'), 'field transfer webhook');
  assert.deepEqual(sent.body.objects, [
    {kind:'custom-field-definition',id:field.id,projectId:f.main.id,operation:'updated'},
  ]);
  const flushed = await until(async () =>
    (await deliveries(f, sub.id)).find(row => row.event_id === sent.body.id && row.status === 'delivered'), 'transfer delivery recorded');
  assert.equal(flushed.status, 'delivered');
  assert.equal((await deliveries(f, sub.id)).length, 1);
});
