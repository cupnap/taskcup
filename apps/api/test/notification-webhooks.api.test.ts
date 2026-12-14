import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue, WorkflowState} from '@taskcup/shared';
import {webhookPath, webhookReceiver, withWebhookEnv, until} from './fixtures/webhooks';
import {issueFixture, rejected, response} from './issues-fixture';

test('notification webhooks scope administration, emit scheme and template metadata, and match custom events by visible issue', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const receiver = await webhookReceiver(t, request => request.reply.writeHead(204).end());
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Сверить поставку с ведомостью'}),201);
  const other = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Закрытая внутренняя проверка'}),201);
  const systemEvents = ['mail.template.changed','notification.event.changed'];
  for (const event of systemEvents) {
    const attempt = await f.request(f.admin,webhookPath(f),'POST',{
      name:'Недопустимая подписка на системное событие',url:receiver.url,events:[event],
    });
    assert.equal(attempt.status,400,event + ' requires a system webhook');
    await rejected(attempt,400,'WEBHOOK_EVENT_SCOPE');
  }
  await response(await f.request(f.admin,'/admin/webhooks','POST',{
    name:'Настройки уведомлений',url:receiver.url + '/system',events:systemEvents,
  }),201);
  await response(await f.request(f.admin,webhookPath(f),'POST',{
    name:'Контроль поставки',url:receiver.url + '/project',events:['notification.event.emitted','notification.scheme.changed','mail.project-template.changed'],
    tql:'key = ' + issue.key,
  }),201);
  const {id:eventId} = await response<{id:string}>(await f.request(f.admin,'/notifications/custom-events','POST',{
    name:'Подтверждение доступно только в каталоге',description:'Служебное описание события',
  }),201);
  const settings = '/projects/' + f.main.id + '/notification-scheme';
  const scheme = await response<{scheme:{id:string;version:number};projectVersion:number}>(await f.request(f.admin,settings),200);
  await response(await f.request(f.admin,settings,'PATCH',{
    schemeId:scheme.scheme.id,version:scheme.scheme.version,projectVersion:scheme.projectVersion,
    rules:{['custom:' + eventId]:['projectLead']},
  }),200);
  await response(await f.request(f.admin,'/admin/mail/templates/digest/ru','PUT',{
    version:1, template:{subject:'Логистика · {{subject}}',text:'{{content}}',html:'{{content}}'},
  }),200);
  await response(await f.request(f.admin,'/projects/' + f.main.id + '/mail/templates/notification/ru?event=custom:' + eventId,'PUT',{
    version:1, template:{subject:'Правила склада · {{subject}}',text:'{{content}}',html:'{{content}}'},
  }),200);
  const workflowPath = '/projects/' + f.main.id + '/workflow';
  const workflow = await response<WorkflowState>(await f.request(f.admin,workflowPath),200);
  const transition = workflow.live.workflows.find(flow => !flow.typeIds.length)!.transitions
    .find(edge => (edge.from === null || edge.from === issue.statusId) && edge.to !== issue.statusId)!;
  transition.notificationEventId = eventId;
  const draft = await response<WorkflowState>(await f.request(f.admin,workflowPath + '/draft','PUT',{
    version:workflow.version,scheme:workflow.live,
  }),200);
  await response(await f.request(f.admin,workflowPath + '/publish','POST',{version:draft.version}),200);
  for (const {key} of [other, issue])
    await response(await f.request(f.member,'/issues/' + key,'PATCH',{statusId:transition.to}),200);
  await until(() => receiver.requests.length >= 5 || undefined,'Expected five allowed notification webhook deliveries',15_000);
  const events = new Map(receiver.requests.map(({path,body}) => [body.event,{path,objects:body.objects}]));
  assert.equal(receiver.requests.length,5);
  assert.deepEqual(events.get('mail.template.changed'),{path:'/system',objects:[
    {kind:'mail-template',templateKind:'digest',language:'ru',version:2,configured:true},
  ]});
  assert.deepEqual(events.get('notification.event.changed'),{path:'/system',objects:[
    {kind:'notification-event',id:eventId,operation:'created'},
  ]});
  assert.deepEqual(events.get('notification.scheme.changed'),{path:'/project',objects:[
    {kind:'notification-scheme',id:scheme.scheme.id,projectId:f.main.id,operation:'customized'},
  ]});
  assert.deepEqual(events.get('mail.project-template.changed'),{path:'/project',objects:[
    {kind:'mail-template',templateKind:'notification',language:'ru',event:'custom:' + eventId,projectId:f.main.id,version:2,configured:true},
  ]});
  const emission = events.get('notification.event.emitted');
  assert.equal(emission?.path,'/project');
  assert.equal(emission?.objects.length,1);
  const notified = emission?.objects[0];
  assert.equal(notified?.kind,'issue');
  assert.equal(notified.id,issue.id);
  assert.deepEqual(notified.notificationEventIds,[eventId]);
  assert.doesNotMatch(JSON.stringify(receiver.requests.map(({body}) => body)),/Логистика|Правила склада|Служебное описание|Подтверждение доступно/);
});
