import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type { DeliveredEvent } from '@taskcup/shared';
import { io } from 'socket.io-client';
import type {Page, SavedReport, SavedReportData, SavedReportSummary, WebhookDelivery} from '@taskcup/shared';
import {subscribe, until, webhookPath, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';
import {issueFixture, response} from './issues-fixture';

test('custom reports preserve layout and scope all widgets to visible project issues', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/reports/saved';
  const second = await f.project('COLD', f.viewer);
  const shown = await response<{id: string; key: string}>(await f.request(f.admin,f.list,'POST',{title:'Распределить ночную смену'}),201);
  const secret = await response<{id: string}>(await f.request(f.admin,f.list,'POST',{title:'Закрытая отгрузка'}),201);
  await response(await f.request(f.viewer,'/projects/' + second.id + '/issues','POST',{title:'Проверить охладитель'}),201);
  await f.db.pool.query(
    `WITH level AS (INSERT INTO permission_levels(project_id,name,principals)
      VALUES($1,'Закрытая смена',ARRAY['role:admin']) RETURNING id)
      UPDATE issues SET security_level_id=level.id FROM level WHERE issues.id=$2`, [f.main.id, secret.id],
  );
  await f.db.pool.query(
    "INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value) VALUES($1,$2,'title',to_jsonb($3::text),to_jsonb($4::text))",
    [shown.id,f.admin.id,'График дежурств','Распределить ночную смену'],
  );
  const source = {kind:'tql',q:'project = SHIP OR project = COLD'} as const;
  const count = {id:randomUUID(),name:'В очереди',width:'half',kind:'count',source};
  const list = {id:randomUUID(),name:'План смены',width:'full',kind:'results',source,pageSize:10};
  const chart = {id:randomUUID(),name:'По статусам',width:'half',kind:'distribution',source,chart:'donut',field:'status'};
  const activity = {id:randomUUID(),name:'Последние изменения',width:'half',kind:'activity',source,pageSize:10};
  const layout = {widgets:[count,list,chart,activity]};
  const create = {name:'Еженедельная сводка',layout};
  await response(await f.request(f.viewer,path,'POST',create),403);
  await response(await f.request(f.outsider,path),404);
  await response(await f.request(f.admin,path,'POST',{...create,layout:{widgets:[count,count]}}),400);
  await response(await f.request(f.admin,path,'POST',{...create,layout:{widgets:[{...count,name:'\ud800'}]}}),400);
  await response(await f.request(f.admin,path,'POST',{...create,layout:{widgets:[{...count,source:{kind:'tql',q:'status ='}}]}}),400);
  const saved = await response<{id: string; revision: number; layout: typeof layout}>(
    await f.request(f.admin,path,'POST',create),201,
  );
  assert.equal(saved.revision,1);
  assert.deepEqual(saved.layout,layout);
  const report = path + '/' + saved.id;
  await response(await f.request(f.viewer,report),403);
  await response(await f.request(f.viewer,report + '/data'),200);
  const data = await response<{widgets: {id:string; data:{rows: Record<string, unknown>[]; total?:number}}[]}>(
    await f.request(f.viewer,report + '/data'),200,
  );
  assert.deepEqual(data.widgets.map(widget => widget.id),layout.widgets.map(widget=>widget.id));
  assert.equal(data.widgets[0]?.data.total,1);
  assert.deepEqual(data.widgets[1]?.data.rows.map(row => row.title),['Распределить ночную смену']);
  assert.deepEqual(data.widgets[2]?.data.rows.map(row => row.count),[1]);
  assert.deepEqual(new Set(data.widgets[3]?.data.rows.map(row => row.field)),new Set(['created','title']));
  assert.ok(!JSON.stringify(data).includes('project = SHIP'));
  assert.ok(!JSON.stringify(data).includes('Закрытая отгрузка'));
  assert.ok(!JSON.stringify(data).includes('Проверить охладитель'));
  await response(await f.request(f.outsider,report + '/data'),404);
  await response(await f.request(f.viewer,path + '/' + randomUUID() + '/data'),404);
  await response(await f.request(f.viewer,path + '/мусор/data'),400);
  const update = {revision:saved.revision,name:create.name,layout:{widgets:[{...list,width:'half'},count,activity,chart]}};
  const results = await Promise.all([
    f.request(f.admin,report,'PATCH',update),
    f.request(f.admin,report,'PATCH',{...update,name:'Другой вариант'}),
  ]);
  assert.deepEqual(results.map(result=>result.status).sort(),[200,409]);
  const changed = await response<typeof saved>(results.find(result=>result.status===200)!,200);
  assert.equal(changed.revision,2);
  assert.deepEqual(changed.layout,update.layout);
  await response(await f.request(f.admin,report,'DELETE',{revision:1}),409);
  await response(await f.request(f.admin,report,'DELETE',{revision:2}),204);
  await response(await f.request(f.viewer,report + '/data'),404);
  const {rows: [audit]} = await f.db.pool.query<{count:number}>(
    "SELECT count(*)::int FROM audit_entries WHERE action='report.manage' AND object_id=$1 AND project_id=$2",
    [saved.id,f.main.id],
  );
  assert.equal(audit?.count,3);
  const {rows: events} = await f.db.pool.query<{payload: Record<string, unknown>}>(
    "SELECT payload FROM outbox_events WHERE type='report.saved.changed' AND payload->>'reportId'=$1 ORDER BY position",
    [saved.id],
  );
  assert.deepEqual(events.map(({payload})=>payload),['created','updated','deleted'].map(operation=>({
    projectId:f.main.id,reportId:saved.id,actorId:f.admin.id,operation,
  })));
});

test('custom report widgets stop using a saved filter when its sharing changes or it is deleted', async t => {
  const f = await issueFixture(t);
  const filter = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Маршруты с допуском',q:'project = SHIP',share:{kind:'project',id:f.main.id},
  }),201);
  const path = '/projects/' + f.main.id + '/reports/saved';
  await response(await f.request(f.admin,f.list,'POST',{title:'Передать документы в экспедицию'}),201);
  const widget = {id:randomUUID(),name:'Доступные маршруты',width:'half',kind:'count'};
  const global = {...widget,id:randomUUID(),name:'Все заявки из проекта',source:{kind:'tql',q:''}};
  const input = {name:'График доступа',layout:{widgets:[{...widget,source:{kind:'filter',id:filter.id}},global]}};
  const {id} = await response<{id:string}>(await f.request(f.admin,path,'POST',input),201);
  const report = path+'/'+id+'/data';
  type Data = {widgets: {data: {total?:number; error?:string; rows: unknown[]}}[]};
  const read = () => f.request(f.viewer,report).then(result => response<Data>(result,200));
  assert.equal((await read()).widgets[0]?.data.total,1);
  await response(await f.request(f.admin,'/query/filters/'+filter.id,'PATCH',{share:{kind:'private'}}),200);
  let current = await read();
  assert.equal(current.widgets[0]?.data.error,'NOT_FOUND');
  assert.deepEqual(current.widgets[0]?.data.rows,[]);
  assert.equal(current.widgets[1]?.data.total,1);
  await response(await f.request(f.admin,'/query/filters/'+filter.id,'DELETE'),204);
  current = await read();
  assert.equal(current.widgets[0]?.data.error,'NOT_FOUND');
  assert.equal(current.widgets[1]?.data.total,1);
});

test('another project admin can edit a shared report with an unchanged private source', async t => {
  const f = await issueFixture(t);
  const otherAdmin = await f.user('Мария Доронина');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[f.main.id,otherAdmin.id]);
  const filter = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Личный фильтр ночной смены',q:'project = SHIP',
  }),201);
  await response(await f.request(f.admin,f.list,'POST',{title:'Передать заказ в ночную смену'}),201);
  const path = '/projects/' + f.main.id + '/reports/saved';
  const widget = {id:randomUUID(),name:'Заявки в работе',width:'half',kind:'count',source:{kind:'filter',id:filter.id}};
  const nested = {...widget,id:randomUUID(),name:'Заявки по TQL',source:{kind:'tql',q:'filter = '+filter.id}};
  const input = {name:'График ночной смены',layout:{widgets:[widget,nested]}};
  const created = await response<SavedReport>(await f.request(f.admin,path,'POST',input),201);
  assert.equal(created.ownerId,f.admin.id);
  const report = path+'/'+created.id;
  const patch = {...input,name:'Сводка ночной смены',revision:created.revision};
  await response(await f.request(f.viewer,report,'PATCH',patch),403);
  const updated = await response<SavedReport>(await f.request(otherAdmin,report,'PATCH',patch),200);
  assert.equal(updated.ownerId,f.admin.id);
  assert.deepEqual(await response(await f.request(otherAdmin,report),200),updated);
  await response(await f.request(f.admin,report,'PATCH',patch),409);
  await response(await f.request(otherAdmin,report,'PATCH',{
    ...patch,revision:updated.revision,layout:{widgets:[{...widget,id:randomUUID()}]},
  }),404);
  const owner = await response<SavedReportData>(await f.request(f.admin,report+'/data'),200);
  assert.deepEqual(owner.widgets.map(({data}) => data.total),[1,1]);
  for (const actor of [f.viewer,otherAdmin]) {
    const visible = await response<Page<SavedReportSummary>>(await f.request(actor,path),200);
    assert.deepEqual(visible.items,[{id:created.id,name:updated.name,revision:updated.revision}]);
    const data = await response<SavedReportData>(await f.request(actor,report+'/data'),200);
    assert.deepEqual(data.widgets.map(({data}) => data),[
      {id:widget.id,rows:[],error:'NOT_FOUND'},
      {id:nested.id,rows:[],error:'INVALID_INPUT'},
    ]);
    assert.ok(!JSON.stringify(data).includes(filter.id));
    assert.ok(!('ownerId' in data));
  }
  await response(await f.request(otherAdmin,report,'DELETE',{revision:updated.revision}),204);
});

test('a saved report in an inaccessible project and a nonexistent report have the same 404', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/reports/saved';
  const other = await f.project('COLD',f.outsider);
  const otherPath = '/projects/' + other.id + '/reports/saved';
  const input = {name:'Закрытая сводка по холодовой цепи',layout:{widgets:[]}};
  const created = await response<SavedReport>(await f.request(f.outsider,otherPath,'POST',input),201);
  const hidden = otherPath+'/'+created.id;
  const missing = path+'/'+randomUUID();
  for (const [method, suffix, body] of [
    ['GET','/data',undefined], ['GET','',undefined],
    ['PATCH','',{...input,revision:created.revision}], ['DELETE','',{revision:created.revision}],
  ] as const) {
    const a = await response(await f.request(f.admin,hidden+suffix,method,body),404);
    const b = await response(await f.request(f.admin,missing+suffix,method,body),404);
    assert.deepEqual(a,b);
  }
});

test('concurrent project admins share one five-report limit and deleting a report frees a slot', async t => {
  const f = await issueFixture(t);
  const otherAdmin = await f.user('Дмитрий Агеев');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[f.main.id,otherAdmin.id]);
  const path = '/projects/' + f.main.id + '/reports/saved';
  const requests = await Promise.all(Array.from({length:6},(_,index) =>
    f.request(index%2 ? otherAdmin : f.admin,path,'POST',{name:'Отгрузки за смену '+(index+1),layout:{widgets:[]}}),
  ));
  assert.deepEqual(requests.map(({status}) => status).sort(),[201,201,201,201,201,409]);
  const list = await response<Page<SavedReportSummary>>(await f.request(f.viewer,path),200);
  assert.equal(list.items.length,5);
  const other = await f.project('COLD',otherAdmin);
  await response(await f.request(otherAdmin,'/projects/'+other.id+'/reports/saved','POST',{
    name:'Сводка по холодовой цепи',layout:{widgets:[]},
  }),201);
  const [first] = list.items;
  await response(await f.request(otherAdmin,path+'/'+first!.id,'DELETE',{revision:first!.revision}),204);
  await response(await f.request(f.admin,path,'POST',{name:'Сводка новой смены',layout:{widgets:[]}}),201);
});


test('report event uses current report permissions inside an already-open project room', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/reports/saved';
  const socket = io(new URL(f.base).origin, {
    transports:['websocket'],reconnection:false,autoConnect:false,timeout:2000,
    extraHeaders:{cookie:f.viewer.cookie,origin:'http://taskcup.test'},
  });
  t.after(() => {socket.disconnect();});
  await new Promise<void>((resolve,reject) => {
    socket.once('connect',resolve);
    socket.once('connect_error',reject);
    socket.connect();
  });
  assert.deepEqual(await socket.timeout(2000).emitWithAck('project.subscribe',{projectId:f.main.id}),{ok:true});
  const reports: string[] = [];
  socket.on('project.event',(event: DeliveredEvent) => {
    if (event.type === 'report.saved.changed') reports.push(event.payload.reportId);
  });
  const afterNextIssue = () => new Promise<void>((resolve,reject) => {
    const timer = setTimeout(() => {
      socket.off('project.event',receive);
      reject(Error('Project room did not receive the issue event'));
    },4500);
    function receive(event: DeliveredEvent) {
      if (event.type !== 'issue.created') return;
      socket.off('project.event',receive);
      clearTimeout(timer);
      resolve();
    }
    socket.on('project.event',receive);
  });
  const first = await response<{id: string}>(await f.request(f.admin,path,'POST',{name:'Сводка смены',layout:{widgets:[]}}),201);
  const before = afterNextIssue();
  await response(await f.request(f.admin,f.list,'POST',{title:'Составить ведомость смены'}),201);
  await before;
  assert.deepEqual(reports,[first.id]);
  await f.db.pool.query(`
    UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='report.view'`);
  await response(await f.request(f.admin,path,'POST',{name:'Сводка следующей смены',layout:{widgets:[]}}),201);
  const after = afterNextIssue();
  await response(await f.request(f.admin,f.list,'POST',{title:'Принять следующую смену'}),201);
  await after;
  assert.deepEqual(reports,[first.id]);
});

test('custom report API documents token scopes and webhooks respect current report permission', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const hook = await webhookReceiver(t,({reply}) => {reply.writeHead(204).end();});
  const subscription = await subscribe(f,hook.url,{events:['report.saved.changed']});
  const journal = webhookPath(f)+'/'+subscription.id+'/deliveries';
  const path = '/projects/'+f.main.id+'/reports/saved';
  const route = '/projects/{projectId}/reports/saved';
  type Doc = {paths: Record<string, Record<string, {'x-token-scopes': string[]}>>};
  const docs = await response<Doc>(await f.request(f.admin,'/openapi.json'),200);
  assert.deepEqual(docs.paths[route]?.post?.['x-token-scopes'],['project:admin','project:reports']);
  assert.ok(docs.paths[route+'/{reportId}/data']?.get?.['x-token-scopes'].includes('read'));
  const token = async (scope: string) => (await response<{secret:string}>(
    await f.request(f.admin,'/profile/tokens','POST',{name:'Область для отчёта '+scope,scopes:[scope]}),201,
  )).secret;
  const send = (secret: string, method: string, relative = '', body?: object) => fetch(f.base+path+relative,{
    method,headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:body && JSON.stringify(body),
  });
  const read = await token('read');
  const write = await token('write');
  const configure = await token('project:admin');
  const input = {name:'Внутренние цели смены',layout:{widgets:[]}};
  await response(await send(read,'GET'),200);
  await response(await send(read,'POST','',input),403);
  await response(await send(write,'POST','',input),403);
  const {id} = await response<{id:string}>(await send(configure,'POST','',input),201);
  await response(await send(read,'GET','/'+id+'/data'),200);
  await response(await send(read,'GET','/'+id),403);
  const delivered = await until(() => hook.requests.find(({body}) => body.event==='report.saved.changed'),
    'custom report webhook was not delivered');
  assert.deepEqual(delivered.body.objects,[{kind:'saved-report',id,projectId:f.main.id,operation:'created'}]);
  const page = await response<Page<WebhookDelivery>>(await f.request(f.admin,journal),200);
  assert.equal(page.items[0]?.eventId,delivered.body.id);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:admin') WHERE action='report.view'");
  assert.deepEqual(await response(await f.request(f.admin,journal),200),{items:[],nextCursor:null});
  await response(await f.request(f.admin,journal+'/'+page.items[0]!.id),404);
});
