import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {io, type Socket} from 'socket.io-client';
import type {BulkTask, DeliveredEvent, Issue, IssueSummary, Page, ProjectClientEvents, ProjectServerEvents} from '@taskcup/shared';
import {createIssue, deliveries, subscribe, until, webhookIssueId, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

async function connectedSocket(t: Parameters<typeof issueFixture>[0], base: string, actor: IssueTestUser) {
  const client: Socket<ProjectServerEvents,ProjectClientEvents> = io(new URL(base).origin,{
    transports:['websocket'],autoConnect:false,reconnection:false,timeout:2000,
    extraHeaders:{cookie:actor.cookie,origin:'http://taskcup.test'},
  });
  t.after(() => { client.disconnect(); });
  await new Promise<void>((resolve,reject) => {
    client.once('connect',resolve);
    client.once('connect_error',reject);
    client.connect();
  });
  return client;
}

test('bulk completion and standard webhooks retain project visibility and item history with notifications muted', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const bot = await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Робот отгрузки'}),201);
  await response(await f.request(f.admin,'/projects/' + f.main.id + '/members','POST',{userId:bot.id,role:'viewer'}),201);
  const local = [await createIssue(f,'Уточнить график погрузки'),await createIssue(f,'Проверить пломбу контейнера')];
  const hidden = await createIssue(f,'Закрытый график отгрузки');
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/' + f.main.id + '/permission-levels','POST',{
    name:'Закрытые заявки',principals:['user:' + f.admin.id],
  }),201);
  await response(await f.request(f.admin,'/issues/' + hidden.key + '/security','PUT',{levelId:level.id}),204);
  const remote = await f.project('SORT');
  const other = await createIssue({...f,list:'/projects/' + remote.id + '/issues'},'Согласовать выезд с сортировочного центра');
  const receiver = await webhookReceiver(t,received => received.reply.writeHead(204).end());
  await subscribe(f,receiver.url,{events:['bulk.completed','issue.updated'],actorId:bot.id});
  const title = 'Подтверждено координатором отгрузки';
  const job = await response<BulkTask>(await f.request(f.admin,'/bulk/tasks','POST',{
    selection:{issues:[...local,hidden,other].map(issue => issue.id)},
    operation:{kind:'edit',fields:{title}},
    notify:false,
  }),202);
  const completed = await until(() => receiver.requests.find(({body}) => body.event === 'bulk.completed')?.body,
    'Bulk webhook was not delivered',10000);
  assert.deepEqual(completed.objects,local.map(({id,key,projectId}) => ({kind:'issue',id,key,projectId})));
  const updated = await until(() => receiver.requests.find(({body}) => body.event === 'issue.updated')?.body,
    'Standard webhook was not delivered',10000);
  assert.deepEqual(updated.objects.map(webhookIssueId).sort(),local.map(issue => issue.id).sort());
  for (const previous of local) {
    const object = updated.objects.find(object => webhookIssueId(object) === previous.id);
    assert.ok(object?.kind === 'issue' && object.changes?.some(change =>
      change.field === 'title' && change.before === previous.title && change.after === title));
  }
  const ids = [...local,other].map(issue => issue.id);
  assert.equal((await f.db.pool.query(
    "SELECT 1 FROM outbox_events WHERE type='issue.updated' AND payload->>'issueId'=ANY($1::text[])",[ids],
  )).rowCount,0);
  assert.equal((await f.db.pool.query(
    "SELECT 1 FROM outbox_events WHERE type='bulk.completed' AND payload->>'taskId'=$1",[job.id],
  )).rowCount,1);
});

test('bulk progress socket checks task ownership and reports committed progress during a locked item', async t => {
  const f = await issueFixture(t);
  const first = await createIssue(f,'Принять партию кабельных разъёмов');
  const locked = await createIssue(f,'Нанести маркировку партии');
  const owner = await connectedSocket(t,f.base,f.admin);
  const stranger = await connectedSocket(t,f.base,f.member);
  let changes = 0;
  let unauthorized = 0;
  owner.on('bulk.task.changed',() => { changes++; });
  stranger.on('bulk.task.changed',() => { unauthorized++; });
  const seen: DeliveredEvent[] = [];
  stranger.on('project.event',event => { seen.push(event); });
  assert.deepEqual(await stranger.timeout(2000).emitWithAck('project.subscribe',{projectId:f.main.id}),{ok:true});
  const firstWrite = await f.db.pool.connect();
  const secondWrite = await f.db.pool.connect();
  let id: string;
  let interimChanges = 0;
  try {
    await firstWrite.query('BEGIN');
    await firstWrite.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE',[first.id]);
    await secondWrite.query('BEGIN');
    await secondWrite.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE',[locked.id]);
    ({id} = await response<BulkTask>(await f.request(f.admin,'/bulk/tasks','POST',{
      selection:{issues:[first.id,locked.id]},
      operation:{kind:'edit',fields:{title:'Проверить комплектность по описи'}},
    }),202));
    const denied = await stranger.timeout(2000).emitWithAck('bulk.task.subscribe',{taskId:id});
    assert.deepEqual(denied,await stranger.timeout(2000).emitWithAck('bulk.task.subscribe',{taskId:randomUUID()}));
    assert.ok('error' in denied && denied.error.code === 'NOT_FOUND');
    assert.deepEqual(await owner.timeout(2000).emitWithAck('bulk.task.subscribe',{taskId:id}),{ok:true});
    await firstWrite.query('ROLLBACK');
    await until(() => changes > 0 ? true : undefined,'Task owner did not receive committed progress');
    const report = await until(async () => {
      const task = await response<BulkTask>(await f.request(f.admin,'/bulk/tasks/' + id),200);
      return task.processed === 1 ? task : undefined;
    },'Progress was blocked by the second item');
    assert.equal(report.succeeded,1);
    assert.equal(report.state,'running');
    interimChanges = changes;
  } finally {
    await firstWrite.query('ROLLBACK');
    firstWrite.release();
    await secondWrite.query('ROLLBACK');
    secondWrite.release();
  }
  await until(() => changes > interimChanges ? true : undefined,'Task owner did not receive the final committed status');
  const task = await until(async () => {
    const report = await response<BulkTask>(await f.request(f.admin,'/bulk/tasks/' + id!),200);
    return report.state === 'completed' ? report : undefined;
  },'Bulk task did not complete after the issue lock released');
  assert.equal(task.succeeded,2);
  const invalidation = await until(() => seen.find(event => event.type === 'permissions.changed'),
    'Open project did not receive bulk invalidation');
  assert.deepEqual(invalidation.payload,{projectId:f.main.id});
  assert.equal(unauthorized,0);
});

test('bulk security edit invalidates an open project and sends only readable work item references', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const bot = await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Робот общих заявок'}),201);
  const project = '/projects/' + f.main.id;
  await response(await f.request(f.admin,project + '/members','POST',{userId:bot.id,role:'viewer'}),201);
  const issue = await createIssue(f,'Проверить реквизиты по заявке на отгрузку');
  const path = '/issues/' + issue.key;
  const level = await response<{id:string}>(await f.request(f.admin,project + '/permission-levels','POST',{
    name:'Внутренняя проверка склада',principals:['role:admin'],
  }),201);
  const screen = await response<{id:string}>(await f.request(f.admin,'/admin/screens/screens','POST',{
    name:'Защищённое редактирование',description:'',
    tabs:[{id:randomUUID(),name:'Заявка',fields:['title','securityLevelId']}],
  }),201);
  const ops = await response<{id:string}>(await f.request(f.admin,'/admin/screens/screen-schemes','POST',{
    name:'Операции склада',description:'',defaultScreenId:screen.id,
  }),201);
  const scheme = await response<{id:string}>(await f.request(f.admin,'/admin/screens/type-screen-schemes','POST',{
    name:'Заявки склада',description:'',defaultSchemeId:ops.id,mappings:[],
  }),201);
  await response(await f.request(f.admin,project + '/screens/scheme','PUT',{schemeId:scheme.id,version:0}),200);
  assert.equal((await response<Issue>(await f.request(f.viewer,path),200)).title,issue.title);
  const initialList = await response<Page<IssueSummary>>(await f.request(f.viewer,f.list),200);
  assert.ok(initialList.items.some(item => item.id === issue.id));
  const socket = await connectedSocket(t,f.base,f.viewer);
  const seen: DeliveredEvent[] = [];
  socket.on('project.event',event => { seen.push(event); });
  assert.deepEqual(await socket.timeout(2000).emitWithAck('project.subscribe',{projectId:f.main.id}),{ok:true});
  const privileged = await webhookReceiver(t,received => received.reply.writeHead(204).end());
  const publicProject = await webhookReceiver(t,received => received.reply.writeHead(204).end());
  await subscribe(f,privileged.url,{events:['bulk.completed','issue.updated']});
  const publicHook = await subscribe(f,publicProject.url,{events:['bulk.completed','issue.updated'],actorId:bot.id});

  const task = await response<BulkTask>(await f.request(f.admin,'/bulk/tasks','POST',{
    selection:{issues:[issue.id]},operation:{kind:'edit',fields:{securityLevelId:level.id}},
  }),202);
  const {id} = await until(async () => (await f.db.pool.query<{id:string}>(
    "SELECT id FROM outbox_events WHERE type='bulk.completed' AND payload->>'taskId'=$1",[task.id],
  )).rows[0],'Bulk edit did not publish its completion');
  assert.equal((await response<BulkTask>(await f.request(f.admin,'/bulk/tasks/' + task.id),200)).succeeded,1);
  await rejected(await f.request(f.viewer,path),404,'NOT_FOUND');
  const refreshedList = await response<Page<IssueSummary>>(await f.request(f.viewer,f.list),200);
  assert.equal(refreshedList.items.some(item => item.id === issue.id),false);
  const invalidation = await until(() => seen.find(event => event.id === id),'Project did not receive the committed visibility change');
  assert.deepEqual(invalidation,{id,type:'permissions.changed',payload:{projectId:f.main.id}});
  const published = await until(() => privileged.requests[0]?.body,'Authorized bulk completion webhook was not delivered');
  assert.equal(published.event,'bulk.completed');
  assert.deepEqual(published.objects,[{kind:'issue',id:issue.id,key:issue.key,projectId:f.main.id}]);
  await until(async () => (await deliveries(f,publicHook.id)).find(row => row.status === 'skipped'),
    'Webhook without issue visibility was not skipped');
  assert.deepEqual(publicProject.requests,[]);
});
