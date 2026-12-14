import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {WebhookSubscription} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';
import {createIssue, deliveries, subscribe, until, webhookPath, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';

test('managed account webhooks are system-only and deliver identifiers without personal data', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const receiver = await webhookReceiver(t, ({reply}) => reply.writeHead(204).end());
  const input = {name: 'Изменения каталога пользователей', url: receiver.url, events: ['identity.account.changed']};
  await rejected(await f.request(f.viewer, '/admin/webhooks', 'POST', input), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, '/projects/' + f.main.id + '/webhooks', 'POST', input), 400, 'WEBHOOK_EVENT_SCOPE');
  const {item} = await response<{item: WebhookSubscription}>(await f.request(f.admin, '/admin/webhooks', 'POST', input), 201);
  const managed = {name: 'Исправленное личное имя', email: 'new-address@example.test'};
  await response(await f.request(f.admin, '/users/' + f.member.id + '/profile', 'PATCH', managed), 200);
  await until(async () => (await deliveries(f, item.id)).find(row => row.status === 'delivered'), 'account change delivered');
  assert.deepEqual(receiver.requests[0]?.body.objects, [{
    kind: 'directory-account', id: f.member.id, operation: 'profile-updated',
  }]);
  assert.doesNotMatch(JSON.stringify(receiver.requests[0]?.body), /Исправленное|new-address/);
  const journal = await deliveries(f, item.id);
  assert.equal(journal.length, 1);
  await f.db.pool.query('UPDATE webhook_subscriptions SET actor_id=$2 WHERE id=$1', [item.id, f.viewer.id]);
  await rejected(await f.request(f.admin, '/admin/webhooks/' + item.id + '/deliveries/' + journal[0]!.id), 404, 'NOT_FOUND');
});

test('resolved access requests expose no content and disappear from the journal when issue visibility is revoked', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const receiver = await webhookReceiver(t, ({reply}) => reply.writeHead(204).end());
  const item = await subscribe(f, receiver.url, {events: ['access-requests.resolved']});
  const issue = await createIssue(f, 'Материалы кадрового расследования');
  const {rows: [level]} = await f.db.pool.query<{id: string}>(`
    INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Расследование',ARRAY['user:'||$2]) RETURNING id`,
    [f.main.id, f.admin.id],
  );
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1', [issue.id, level!.id]);
  await response(await f.request(f.outsider, '/access-requests/resource', 'POST', {target: 'issue', reference: issue.key}), 202);
  const {items: [request]} = await response<{items: {id: string}[]}>(
    await f.request(f.admin, '/projects/' + f.main.id + '/access-requests'), 200,
  );
  await response(await f.request(f.admin, '/projects/' + f.main.id + '/access-requests/' + request!.id + '/decision',
    'POST', {decision: 'declined'}), 200);
  const delivery = await until(async () => (await deliveries(f, item.id)).find(row => row.status === 'delivered'), 'resolution delivered');
  assert.deepEqual(receiver.requests[0]?.body.objects, [{
    kind: 'access-request', id: request!.id, projectId: f.main.id, issueId: issue.id, operation: 'declined',
  }]);
  const journal = webhookPath(f) + '/' + item.id + '/deliveries/' + delivery.id;
  await response(await f.request(f.admin, journal), 200);
  await f.db.pool.query("UPDATE permission_levels SET principals=ARRAY['user:'||$2] WHERE id=$1", [level!.id, f.viewer.id]);
  await rejected(await f.request(f.admin, journal), 404, 'NOT_FOUND');
});
