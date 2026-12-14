import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {AutomationRule, CustomFieldDefinition, Page, SiteConfigurationItem, WebhookSubscription} from '@taskcup/shared';
import {createIssue, deliveries, subscribe, until, updateIssue, webhookPath, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';
import {issueFixture, rejected, response} from './issues-fixture';

const configuration = '/admin/settings/configuration';
const cleanup = (id: string) => configuration + '/fields/' + id;
type Fixture = Awaited<ReturnType<typeof issueFixture>>;

async function createField(f: Fixture, name: string) {
  return response<CustomFieldDefinition>(await f.request(f.admin,'/custom-fields','POST',{name,kind:'text'}),201);
}

async function expectDependency(f: Fixture, field: CustomFieldDefinition, kind: string, id: string, name: string) {
  const blocked = await f.request(f.admin,cleanup(field.id),'DELETE');
  assert.equal(blocked.status,409,await blocked.clone().text());
  assert.deepEqual((await blocked.json()).error, {
    code:'CUSTOMFIELD_IN_USE',message:'Это поле используется в сохранённых запросах.',
    details:{dependencies:[{kind,id,name,containerId:id}]},
  });
  const items = await response<Page<SiteConfigurationItem>>(await f.request(f.admin,configuration),200);
  const item = items.items.find(candidate => candidate.id === field.id);
  assert.equal(item?.cleanupEligible,false);
  assert.deepEqual(item?.dependencies,[{kind,id,name,containerId:id}]);
}

test('webhook filters block optimizer cleanup and keep delivering the matching issue', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const field = await createField(f,'Номер отгрузки');
  const receiver = await webhookReceiver(t,({reply}) => reply.writeHead(204).end());
  const hook = await subscribe(f,receiver.url,{tql:`"${field.name}" IS EMPTY`});
  const issue = await createIssue(f,'Первая проверка');
  await updateIssue(f,issue.key,{title:'Перед очисткой поля'});
  await until(() => receiver.requests[0], 'Webhook delivery before field cleanup');

  await expectDependency(f,field,'webhook-subscription',hook.id,hook.name);
  await rejected(await f.request(f.member,cleanup(field.id),'DELETE'),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,cleanup('invalid'),'DELETE'),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,cleanup(randomUUID()),'DELETE'),404,'NOT_FOUND');

  await updateIssue(f,issue.key,{title:'После попытки очистки поля'});
  await until(() => receiver.requests[1], 'Webhook delivery after blocked field cleanup');
  await until(async () => {
    const jobs = await deliveries(f,hook.id);
    if (jobs.length === 2 && jobs.every(job => job.status === 'delivered')) return jobs;
  }, 'Both webhook deliveries succeeded');

  await response(await f.request(f.admin,webhookPath(f)+'/'+hook.id,'PATCH',{enabled:false}),200);
  await expectDependency(f,field,'webhook-subscription',hook.id,hook.name);
  await response(await f.request(f.admin,webhookPath(f)+'/'+hook.id,'DELETE'),204);
  await response(await f.request(f.admin,cleanup(field.id),'DELETE'),204);
});

test('optimizer tracks scheduled triggers, TQL conditions, lookups and branches in automation rules', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const fields = [];
  for (const name of ['Номер заявки','Индекс склада','Код ведомости','Артикул партии','Площадка приёмки'])
    fields.push(await createField(f,name));
  const [scheduled,condition,lookup,branch,conditional] = fields.map(field => `cf[${field.id}] IS EMPTY`);
  const path = '/projects/' + f.main.id + '/automation/rules';
  const name = 'Проверка входящих ведомостей';
  const rule = await response<AutomationRule>(await f.request(f.admin,path,'POST',{
    name,enabled:false,trigger:{kind:'scheduled',cron:'0 3 * * *',tql:scheduled},
    steps:[
      {kind:'condition',condition:{kind:'tql',query:condition}},
      {kind:'lookupIssues',query:lookup},
      {kind:'branch',relation:'tql',query:branch},
      {kind:'if',condition:{kind:'tql',query:conditional}},
    ],
  }),201);
  for (const field of fields) await expectDependency(f,field,'automation-rule',rule.id,name);
  await response(await f.request(f.admin,path+'/'+rule.id,'DELETE'),204);
  for (const field of fields) await response(await f.request(f.admin,cleanup(field.id),'DELETE'),204);
});

test('a webhook query save racing a field cleanup cannot leave a broken subscription', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const field = await createField(f,'Регион обработки');
  const receiver = await webhookReceiver(t,({reply}) => reply.writeHead(204).end());
  const hook = {name:'Маршрутизация склада',url:receiver.url,events:['issue.updated'],tql:`"${field.name}" IS EMPTY`};
  const [saved,removed] = await Promise.all([
    f.request(f.admin,webhookPath(f),'POST',hook),
    f.request(f.admin,cleanup(field.id),'DELETE'),
  ]);
  if (saved.status === 201) {
    const {item} = await response<{item:WebhookSubscription}>(saved,201);
    await rejected(removed,409,'CUSTOMFIELD_IN_USE');
    const stored = await response<WebhookSubscription>(await f.request(f.admin,webhookPath(f)+'/'+item.id),200);
    assert.equal(stored.tql,hook.tql);
  } else {
    await response(removed,204);
    assert.ok([400,404,409].includes(saved.status),await saved.text());
  }
});

test('chat channel subscriptions block optimizer cleanup until the subscription is removed', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const field = await createField(f,'Номер рейса для канала');
  const installation = await response<{id:string}>(await f.request(f.admin,'/admin/chat/installations','POST',{
    provider:'teams',name:'Диспетчерская',appId:randomUUID(),tenantId:randomUUID(),clientSecret:randomUUID(),
  }),201);
  const {rows:[channel]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO chat_conversations(installation_id,external_id,name) VALUES($1,'field-dependency','Канал отгрузок') RETURNING id`,[installation.id]);
  await f.db.pool.query('INSERT INTO chat_project_channels VALUES($1,$2)',[f.main.id,channel!.id]);
  const path = '/projects/'+f.main.id+'/chat/subscriptions';
  const subscription = await response<{id:string}>(await f.request(f.admin,path,'POST',{
    confirmAudience:true,channelId:channel!.id,query:`"${field.name}" IS NOT EMPTY`,events:['issue.created'],
  }),201);
  await expectDependency(f,field,'chat-subscription',subscription.id,'Канал отгрузок');
  await response(await f.request(f.admin,path+'/'+subscription.id,'DELETE'),204);
  await response(await f.request(f.admin,cleanup(field.id),'DELETE'),204);
});
