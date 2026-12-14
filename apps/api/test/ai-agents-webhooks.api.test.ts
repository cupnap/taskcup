import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {AgentProfile, WebhookSubscription} from '@taskcup/shared';
import {deliveries, until, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';
import {issueFixture, response} from './issues-fixture';

test('agent webhooks carry only public references and respect the delivery actor', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const project = '/projects/' + f.main.id;
  const receiver = await webhookReceiver(t, ({reply}) => {reply.writeHead(204).end();});
  const subscription = await response<{item: WebhookSubscription}>(await f.request(f.admin, project + '/webhooks', 'POST', {
    name: 'Агенты релизов', url: receiver.url, events: ['ai-agents.profile.changed', 'ai-agents.session.started'],
  }), 201);
  const agent = await response<AgentProfile>(await f.request(f.admin, project + '/agents', 'POST', {
    name: 'Проверка поставок', description: '', instructions: 'Внутреннее описание процедуры.', enabled: true,
  }), 201);
  const delivery = await until(async () => (await deliveries(f, subscription.item.id)).find(item => item.status === 'delivered'), 'agent profile delivered');
  assert.deepEqual(receiver.requests[0]?.body.objects, [{
    kind: 'agent-profile', id: agent.id, projectId: f.main.id, operation: 'create',
  }]);
  assert.doesNotMatch(JSON.stringify(receiver.requests[0]?.body), /внутреннее|accountId|instructions/i);
  const journal = project + '/webhooks/' + subscription.item.id + '/deliveries';
  const history = await response<{items: unknown[]}>(await f.request(f.admin, journal), 200);
  assert.equal(history.items.length, 1);
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY[]::text[] WHERE action='ai-agents.manage'");
  await response(await f.request(f.admin, journal + '/' + delivery.id), 404);

  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [f.main.id, agent.accountId]);
  const issue = await response<{id: string}>(await f.request(f.member, f.list, 'POST', {title: 'Проверить мартовский выпуск'}), 201);
  const pending = await response<{id: string}>(await f.request(f.member, project + '/agents/' + agent.id + '/sessions', 'POST', {
    issueId: issue.id, prompt: 'Конфиденциальный план выпуска для перевозчика.',
  }), 201);
  const {body} = await until(async () => receiver.requests.find(request => request.body.event === 'ai-agents.session.started'),
    'issue collaboration delivered');
  assert.ok(body.objects.some(object => 'id' in object && object.id === issue.id));
  assert.doesNotMatch(JSON.stringify(body), new RegExp(pending.id + '|перевозчик'));

  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['role:admin'] WHERE action='ai-agents.manage'");
  await response(await f.request(f.admin,project+'/agents/'+agent.id,'DELETE',{version:agent.version}),204);
  const removed=await until(async()=>receiver.requests.find(request=>
    request.body.objects.some(object=>object.kind==='agent-profile' && object.operation==='delete')),
  'agent deletion delivered');
  assert.deepEqual(removed.body.objects,[{kind:'agent-profile',id:agent.id,projectId:f.main.id,operation:'delete'}]);
  const {rows}=await f.db.pool.query(`SELECT actor_id,project_id,object_id FROM audit_entries
    WHERE action='ai-agents.manage' AND method='DELETE'`);
  assert.deepEqual(rows,[{actor_id:f.admin.id,project_id:f.main.id,object_id:agent.id}]);
});
