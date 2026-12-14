import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { webhookEventSchema, type ChecklistTemplate, type WebhookEvent, type WebhookSubscription } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';
import { deliveries, subscribe, until, webhookPath, webhookReceiver, withWebhookEnv } from './fixtures/webhooks';

const editorEvents: WebhookEvent[] = ['editor.settings.changed', 'editor.templates.changed'];

test('editor settings and checklist template events are public and accepted only from webhook managers', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  for (const event of editorEvents) assert.equal(webhookEventSchema.safeParse(event).success, true, event);
  const body = (events: unknown) => ({name: 'Аудит настроек редактора', url: 'http://127.0.0.1:1/editor', events});
  const created = await response<{item: WebhookSubscription}>(await f.request(f.admin, webhookPath(f), 'POST', body(editorEvents)), 201);
  assert.deepEqual(created.item.events, editorEvents);
  for (const garbage of [['editor.everything.changed'], ['editor.settings.changed', 'editor.settings.changed'], [42], 'editor.settings.changed', [null]])
    await rejected(await f.request(f.admin, webhookPath(f), 'POST', body(garbage)), 400, 'INVALID_INPUT');
  for (const person of [f.member, f.viewer])
    assert.ok([403, 404].includes((await f.request(person, webhookPath(f), 'POST', body(editorEvents))).status));
  await rejected(await f.request(f.outsider, webhookPath(f), 'POST', body(editorEvents)), 404, 'NOT_FOUND');
  assert.ok([403, 404].includes((await f.request(f.admin, '/admin/webhooks', 'POST', body(editorEvents))).status));
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await response(await f.request(f.admin, '/admin/webhooks', 'POST', body(editorEvents)), 201);
  const patched = await response<WebhookSubscription>(await f.request(f.admin, webhookPath(f) + '/' + created.item.id, 'PATCH',
    {events: ['editor.templates.changed']}), 200);
  assert.deepEqual(patched.events, ['editor.templates.changed']);
});

test('editor events deliver the current settings and templates with an allowlisted projection', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const receiver = await webhookReceiver(t, ({reply}) => { reply.writeHead(204).end(); });
  const hook = await subscribe(f, receiver.url, {events: editorEvents});
  const of = (event: string, count = 1) => until(() => {
    const found = receiver.requests.filter(({body}) => body.event === event);
    return found.length >= count ? found : undefined;
  }, 'delivery of ' + event, 8000).catch(async (error: Error) => {
    throw Error(error.message + ' ' + JSON.stringify(await deliveries(f, hook.id)));
  });

  await response(await f.request(f.admin, '/projects/' + f.main.id + '/editor-settings', 'PATCH', {renderers: {description: 'plain'}, confirmLoss: true}), 200);
  const [settings] = await of('editor.settings.changed');
  assert.deepEqual(settings!.body.actor, {id: f.admin.id});
  assert.deepEqual(settings!.body.objects, [{kind: 'editorSettings', id: f.main.id, projectId: f.main.id, renderers: {description: 'plain', comment: 'rich'}}]);

  const templates = '/projects/' + f.main.id + '/checklist-templates';
  const template = await response<ChecklistTemplate>(await f.request(f.admin, templates, 'POST',
    {name: 'Приёмка паллет на рампе №2', items: ['Проверить пломбы', 'Сверить накладную с актом', 'Сфотографировать повреждения']}), 201);
  const [createdTemplate] = await of('editor.templates.changed');
  assert.deepEqual(createdTemplate!.body.actor, {id: f.admin.id});
  assert.deepEqual(createdTemplate!.body.objects, [{
    kind: 'checklistTemplate', id: template.id, projectId: f.main.id, deleted: false, name: template.name, items: template.items,
    createdAt: new Date(template.createdAt).toISOString(), updatedAt: new Date(template.updatedAt).toISOString(),
  }]);
  assert.doesNotMatch(JSON.stringify(createdTemplate!.body.objects), /created_?by|email|secret/i);

  await response(await f.request(f.admin, templates + '/' + template.id, 'DELETE'), 204);
  const [, deleted] = await of('editor.templates.changed', 2);
  assert.deepEqual(deleted!.body.objects, [{kind: 'checklistTemplate', id: template.id, projectId: f.main.id, deleted: true}]);
  const rows = await until(async () => {
    const pending = await deliveries(f, hook.id);
    if (pending.length < 3 || pending.some(({status}) => ['pending', 'running', 'retry'].includes(status))) return;
    return pending;
  }, 'all three editor deliveries settle', 8000);
  assert.deepEqual(rows.map(({status}) => status), ['delivered', 'delivered', 'delivered']);
});

test('a template gone before delivery and a project the owner lost both settle without errors', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const receiver = await webhookReceiver(t, ({reply}) => { reply.writeHead(204).end(); });
  await subscribe(f, receiver.url + '/gone', {events: editorEvents});
  const missing = randomUUID();
  await f.db.transaction(async ({publish}) => {
    publish({type: 'editor.templates.changed', payload: {projectId: f.main.id, templateId: missing, actorId: f.admin.id}});
  });
  const [gone] = await until(() => {
    const found = receiver.requests.filter(({path}) => path === '/gone');
    return found.length ? found : undefined;
  }, 'delivery for a template removed before it was read', 8000);
  assert.deepEqual(gone!.body.objects, [{kind: 'checklistTemplate', id: missing, projectId: f.main.id, deleted: true}]);

  const hidden = await f.project('DOCK');
  const lost = await response<{item: WebhookSubscription}>(await f.request(f.admin, '/projects/' + hidden.id + '/webhooks', 'POST',
    {name: 'Склад без доступа', url: receiver.url + '/hidden', events: editorEvents}), 201);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [hidden.id, f.admin.id]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')", [hidden.id, f.member.id]);
  await response(await f.request(f.member, '/projects/' + hidden.id + '/editor-settings', 'PATCH', {renderers: {comment: 'plain'}, confirmLoss: true}), 200);
  const settled = await until(async () => {
    const rows = await deliveries(f, lost.item.id);
    const {rows: [subscription]} = await f.db.pool.query<{state: string}>('SELECT state FROM webhook_subscriptions WHERE id=$1', [lost.item.id]);
    const finished = rows.length && rows.every(({status}) => !['pending', 'running', 'retry'].includes(status));
    return finished || subscription!.state !== 'active' ? rows : undefined;
  }, 'delivery for a project the owner can no longer see settles or pauses the subscription', 8000);
  assert.ok(settled.every(({status}) => status !== 'failed' && status !== 'delivered'), JSON.stringify(settled));
  assert.equal(receiver.requests.filter(({path}) => path === '/hidden').length, 0);
});
