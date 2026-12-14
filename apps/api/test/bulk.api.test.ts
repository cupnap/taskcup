import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {bulkKindActions, bulkTaskSchema, type BulkSelectionPreview, type Issue, type IssueOptions, type WorkflowState} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {BulkOperationWorker} from '../src/modules/bulk';
import {Issues} from '../src/modules/issues';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

type Task = {
  id: string; state: string; total: number; processed: number; succeeded: number;
  results: {index: number; key?: string; errorCode?: string}[];
};

async function fixture(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  const create = (title: string) => f.request(f.member,f.list,'POST',{title}).then(res => response<Issue>(res,201));
  const submit = (selection: unknown, operation: unknown, notify = true, actor = f.admin) =>
    f.request(actor,'/bulk/tasks','POST',{selection,operation,notify}).then(res => response<Task>(res,202));
  async function finish(id: string, actor: IssueTestUser = f.admin) {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const task = await response<Task>(await f.request(actor,'/bulk/tasks/' + id),200);
      if (['completed','cancelled','failed'].includes(task.state)) return task;
      await delay(40);
    }
    assert.fail('Bulk task did not finish');
  }
  return {...f,create,submit,finish};
}

test('bulk edit snapshots search matches, records per-item history and emits one silent completion', async t => {
  const {create,submit,finish,db,admin,request} = await fixture(t);
  const a = await create('Сверить накладную № 12345');
  const b = await create('Сверить накладную № 12346');
  const c = await create('Подготовить вечерний отчёт');
  const queued = await submit({tql:'project = SHIP AND summary ~ "накладную"'},{kind:'edit',fields:{labels:['проверено']}},false);
  const done = await finish(queued.id);
  assert.equal(done.succeeded,2);
  assert.equal(done.processed,2);
  assert.equal(done.total,2);
  for (const issue of [a,b,c]) {
    const changed = await response<Issue>(await request(admin,'/issues/' + issue.key),200);
    assert.deepEqual(changed.labels,issue === c ? [] : ['проверено']);
  }
  const history = await db.pool.query<{issue_id:string; new_value:string[]}>(
    "SELECT issue_id,new_value FROM issue_history WHERE field='labels' AND issue_id=ANY($1::uuid[]) ORDER BY issue_id",[[a.id,b.id,c.id]],
  );
  assert.deepEqual(history.rows,[a.id,b.id].sort().map(issue_id => ({issue_id,new_value:['проверено']})));
  const {rows} = await db.pool.query<{payload:{notify:boolean}}>(
    "SELECT payload FROM outbox_events WHERE type='bulk.completed' AND payload->>'taskId'=$1",[queued.id],
  );
  assert.equal(rows.length,1);
  assert.equal(rows[0]!.payload.notify,false);
  assert.equal((await db.pool.query("SELECT 1 FROM outbox_events WHERE type='issue.updated' AND payload->>'issueId'=ANY($1)",[[a.id,b.id]])).rowCount,0);
});

test('bulk reports partial success, conceals hidden issues and protects task ownership', async t => {
  const {create,project,request,admin,viewer,outsider,submit,finish} = await fixture(t);
  const own = await create('Уточнить условия приёмки');
  const hiddenProject = await project('HIDE',outsider);
  const hidden = await response<Issue>(await request(outsider,'/projects/' + hiddenProject.id + '/issues','POST',{title:'Закрытая задача'}),201);
  const values = [own.id,hidden.id,randomUUID()];
  const queued = await submit({issues:values},{kind:'edit',fields:{title:'Изменение от наблюдателя'}},true,viewer);
  await rejected(await request(admin,'/bulk/tasks/' + queued.id),404,'NOT_FOUND');
  const done = await finish(queued.id,viewer);
  assert.equal(done.succeeded,0);
  assert.deepEqual(done.results.map(r => [r.errorCode,r.key]),[['FORBIDDEN',own.key],['NOT_FOUND',undefined],['NOT_FOUND',undefined]]);
  const mixed = await finish((await submit({issues:values},{kind:'edit',fields:{title:'Проверено владельцем'}})).id);
  assert.equal(mixed.succeeded,1);
  for (const [method,path,body] of [
    ['POST','/bulk/tasks',{selection:{issues:[own.id]},operation:{kind:'edit',fields:{statusId:randomUUID()}}}],
    ['GET','/bulk/tasks/не-id',undefined],
    ['POST','/bulk/fetch',{issues:Array.from({length:101},randomUUID)}],
    ['POST','/bulk/create',{items:Array.from({length:51},() => ({projectId:own.projectId,fields:{title:'Сверить детали'}}))}],
  ] as const) await rejected(await request(admin,path,method,body),400,'INVALID_INPUT');
});

test('every bulk change is denied without the project actions that make a card selectable', async t => {
  const {create,project,request,admin,options,submit,finish,db} = await fixture(t);
  assert.deepEqual(Object.keys(bulkKindActions).sort(),
    bulkTaskSchema.shape.kind.options.filter(kind => !['watch','unwatch','create'].includes(kind)).sort());
  const config = await response<IssueOptions>(await request(admin,options),200);
  const targetProject = await project('NEXT');
  const target = await response<IssueOptions>(await request(admin,'/projects/' + targetProject.id + '/issue-options'),200);
  const operations: Record<keyof typeof bulkKindActions, (issue: Issue) => unknown> = {
    edit: () => ({kind:'edit',fields:{labels:['проверено']}}),
    transition: issue => ({kind:'transition',statusId:config.statuses.find(status => status.id !== issue.statusId)!.id}),
    move: () => ({kind:'move',destination:{projectId:targetProject.id,typeId:target.types.find(type => type.isDefault)!.id}}),
    delete: () => ({kind:'delete'}),
    archive: () => ({kind:'archive'}),
  };
  for (const [kind, operation] of Object.entries(operations) as [keyof typeof bulkKindActions, (issue: Issue) => unknown][]) {
    const issue = await create('Сверить остатки перед операцией ' + kind);
    const actions = [...bulkKindActions[kind]];
    const {rows} = await db.pool.query<{scheme_id:string;action:string;principals:string[]}>(
      'SELECT scheme_id,action,principals FROM permission_rules WHERE action=ANY($1)',[actions]);
    await db.pool.query("UPDATE permission_rules SET principals='{}' WHERE action=ANY($1)",[actions]);
    const task = await finish((await submit({issues:[issue.id]},operation(issue))).id);
    assert.equal(task.succeeded,0,kind + ' ' + JSON.stringify(task));
    assert.ok(task.results[0]?.errorCode,kind);
    for (const row of rows)
      await db.pool.query('UPDATE permission_rules SET principals=$3 WHERE scheme_id IS NOT DISTINCT FROM $1 AND action=$2',[row.scheme_id,row.action,row.principals]);
    const allowed = await finish((await submit({issues:[issue.id]},operation(issue))).id);
    assert.equal(allowed.succeeded,1,kind + ' ' + JSON.stringify(allowed));
  }
});

test('bulk transition, watch, unwatch, move, archive and delete reuse work-item operations', async t => {
  const {create,project,request,main,options,admin,member,submit,finish,db} = await fixture(t);
  const a = await create('Проверить условия поставки');
  const b = await create('Подготовить возврат');
  const targetProject = await project('NEXT');
  const config = await response<IssueOptions>(await request(admin,options),200);
  const target = await response<IssueOptions>(await request(admin,'/projects/' + targetProject.id + '/issue-options'),200);
  const status = config.statuses.find(s => s.id !== a.statusId)!;
  const subtaskType = config.types.find(type => type.subtask)!;
  const child = await response<Issue>(await request(member,'/projects/'+main.id+'/issues','POST',{
    title:'Проверить комплект документов',parentId:a.id,typeId:subtaskType.id,
  }),201);
  const run = async (ids: string[], operation: unknown, actor=admin) => {
    const task = await finish((await submit({issues:ids},operation,true,actor)).id,actor);
    assert.equal(task.succeeded,ids.length,JSON.stringify(task));
  };
  await run([a.id,b.id],{kind:'transition',statusId:status.id});
  assert.equal((await response<Issue>(await request(admin,'/issues/' + a.key),200)).statusId,status.id);
  for (const watching of [true,false]) {
    await run([a.id,b.id],{kind:watching ? 'watch' : 'unwatch'},member);
    assert.equal((await response<{watching:boolean}>(await request(member,'/issues/' + a.key + '/watchers'),200)).watching,watching);
  }
  await run([a.id],{kind:'move',destination:{projectId:targetProject.id,typeId:target.types.find(t => t.isDefault)!.id}});
  assert.equal((await response<Issue>(await request(admin,'/issues/' + a.key),200)).projectId,targetProject.id);
  const archived = await finish((await submit({issues:[a.id]},{kind:'archive'})).id);
  assert.equal(archived.succeeded,1);
  for (const issue of [a,child])
    assert.ok((await response<Issue>(await request(admin,'/issues/' + issue.key),200)).archivedAt);
  const {rows:[changes]} = await db.pool.query<{ids:string[]}>(`
    SELECT ARRAY(SELECT event->'payload'->>'issueId'
      FROM bulk_task_items i CROSS JOIN LATERAL jsonb_array_elements(i.events) event
      WHERE i.task_id=$1 AND event->>'type'='issue.updated' ORDER BY 1) AS ids`,[archived.id]);
  assert.deepEqual(changes?.ids,[a.id,child.id].sort());
  await run([b.id],{kind:'delete'});
  await rejected(await request(admin,'/issues/' + b.key),404,'NOT_FOUND');
  assert.notEqual(main.id,targetProject.id);
});

test('bulk create and fetch apply each row independently across projects', async t => {
  const {request,project,main,member,outsider} = await fixture(t);
  const hidden = await project('SECR',outsider);
  const title = 'Подготовить подробный план работ — ' + 'я'.repeat(195);
  const created = await response<{items:{issue?: Issue; errorCode?: string}[]}>(await request(member,'/bulk/create','POST',{
    items:[{projectId:main.id,fields:{title}},{projectId:hidden.id,fields:{title:'Скрытая очередь'}},
      {projectId:main.id,fields:{title:'Вторая задача'}}],
  }),201);
  const a = created.items[0]!.issue!;
  const b = created.items[2]!.issue!;
  assert.equal(a.title,title);
  assert.equal(created.items[1]!.errorCode,'NOT_FOUND');
  const fetched = await response<{items:{issue?:Issue;errorCode?:string}[]}>(await request(member,'/bulk/fetch','POST',{
    issues:[b.key,randomUUID(),a.id],
  }),200);
  assert.deepEqual(fetched.items.map(i => i.issue?.id ?? i.errorCode),[b.id,'NOT_FOUND',a.id]);
});

test('bulk creation commits the earlier row before the next and records one audit and completion', async t => {
  const f = await fixture(t);
  const issues = f.app.get(Issues);
  const original = issues.createInTransaction.bind(issues);
  let markSecond!: () => void;
  let allowSecond!: () => void;
  const beforeSecond = new Promise<void>(resolve => {markSecond = resolve;});
  const releaseSecond = new Promise<void>(resolve => {allowSecond = resolve;});
  const first = 'Проверить комплект накладных';
  const second = 'Принять следующую поставку';
  t.mock.method(issues,'createInTransaction',async (...args: Parameters<Issues['createInTransaction']>) => {
    if ((args[3] as {title?:string})?.title === second) {
      markSecond();
      await releaseSecond;
    }
    return original(...args);
  });
  const pending = f.request(f.admin,'/bulk/create','POST',{
    items:[first,second].map(title => ({projectId:f.main.id,fields:{title}})),notify:false,
  });
  try {
    await Promise.race([beforeSecond,pending.then(res => assert.fail('Batch ended before the second row: '+res.status))]);
    const {rows} = await f.db.pool.query<{title:string}>('SELECT title FROM issues WHERE title=ANY($1)',[[first,second]]);
    assert.deepEqual(rows,[{title:first}]);
  } finally {
    allowSecond();
  }
  const created = await response<{taskId:string;items:{issue?:Issue}[]}>(await pending,201);
  assert.deepEqual(created.items.map(item => item.issue?.title),[first,second]);
  const {rows:[counts]} = await f.db.pool.query<{audit:number;events:number}>(`
    SELECT (SELECT count(*)::int FROM audit_entries WHERE action='bulk.change' AND object_id=$1) AS audit,
      (SELECT count(*)::int FROM outbox_events WHERE type='bulk.completed' AND payload->>'taskId'=$1::text) AS events`,
    [created.taskId],
  );
  assert.deepEqual(counts,{audit:1,events:1});
});

test('bulk honors the configurable global grant, project permission to silence and token scopes', async t => {
  const {create,submit,finish,request,db,base,admin,member} = await fixture(t);
  const item = await create('Перепроверить артикулы по накладной');
  const input = {selection:{issues:[item.id]},operation:{kind:'edit',fields:{labels:['готово']}}};
  await db.pool.query("UPDATE directory_global_grants SET all_users=false WHERE action='permission-directory.bulk.change'");
  await rejected(await request(member,'/bulk/tasks','POST',input),403,'FORBIDDEN');
  await db.pool.query("UPDATE directory_global_grants SET all_users=true WHERE action='permission-directory.bulk.change'");
  await rejected(await request(member,'/bulk/tasks','POST',{...input,notify:false}),403,'FORBIDDEN');
  await rejected(await request(member,'/bulk/create','POST',{
    items:[{projectId:item.projectId,fields:{title:'Не отправлять уведомления'}}],notify:false,
  }),403,'FORBIDDEN');
  const tokenFor = async (scopes: string[]) => response<{secret:string; id:string}>(await request(
    member,'/profile/tokens','POST',{name:'Проверка очереди ' + scopes.join(', '),scopes},
  ),201);
  const read = await tokenFor(['read']);
  const write = await tokenFor(['write']);
  const bearer = ({secret}: {secret:string}, path: string, body?: unknown) => fetch(base + path,{
    method:body === undefined ? 'GET' : 'POST',
    headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:body === undefined ? undefined : JSON.stringify(body),
  });
  await rejected(await bearer(read,'/bulk/tasks',input),403,'FORBIDDEN');
  const preview = await response<{items:{id:string}[]}>(await bearer(read,'/bulk/selection',{issues:[item.key]}),200);
  assert.deepEqual(preview.items.map(({id}) => id),[item.id]);
  const task = await response<Task>(await bearer(write,'/bulk/tasks',input),202);
  await rejected(await bearer(read,'/bulk/tasks/' + task.id),404,'NOT_FOUND');
  assert.equal((await finish(task.id,member)).succeeded,1);
  const {rows} = await db.pool.query<{object_id:string; action:string}>(
    "SELECT object_id,action FROM audit_entries WHERE action='bulk.change' AND object_id=$1",[task.id],
  );
  assert.deepEqual(rows,[{object_id:task.id,action:'bulk.change'}]);
  const permitted = await finish((await submit(input.selection,input.operation,false,admin)).id);
  assert.equal(permitted.succeeded,1);
});

test('silent bulk admission accepts an issue author grant and denies mixes containing another author', async t => {
  const f = await fixture(t);
  const own = await f.create('Подготовить акт сверки');
  const other = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Проверить приложение к акту'}),201);
  await f.db.pool.query(`
    UPDATE permission_rules SET principals=ARRAY['author'] WHERE action='bulk.silent'
      AND scheme_id=(SELECT permission_scheme_id FROM projects WHERE id=$1)`,[f.main.id]);
  const operation = {kind:'edit',fields:{labels:['согласовано']}};
  const task = await f.submit({issues:[own.id]},operation,false,f.member);
  assert.equal((await f.finish(task.id,f.member)).succeeded,1);
  const preview = await response<BulkSelectionPreview>(await f.request(f.member,'/bulk/selection','POST',{issues:[own.id]}),200);
  assert.equal(preview.canSuppress,true);
  await rejected(await f.request(f.member,'/bulk/tasks','POST',{
    selection:{issues:[own.id,other.id]},operation,notify:false,
  }),403,'FORBIDDEN');
});

async function lockIssue(db: Awaited<ReturnType<typeof issueFixture>>['db'], id: string) {
  const client = await db.pool.connect();
  await client.query('BEGIN');
  await client.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE',[id]);
  return async () => {
    await client.query('ROLLBACK');
    client.release();
  };
}

async function waitForRetry(db: Awaited<ReturnType<typeof issueFixture>>['db'], id: string, processed: number) {
  for (let attempt=0; attempt<120; attempt++) {
    const {rows:[task]} = await db.pool.query<{attempts:number; processed:number}>(
      'SELECT attempts,processed FROM bulk_tasks WHERE id=$1',[id],
    );
    if (task?.attempts && task.processed === processed) return;
    await delay(40);
  }
  assert.fail('Bulk worker did not preserve the expected checkpoint on lock timeout');
}

test('bulk cancellation during a lock retry keeps the committed prefix and publishes once', async t => {
  const {create,submit,finish,request,admin,db} = await fixture(t);
  const a = await create('Собрать подтверждения от склада');
  const b = await create('Закрыть пакет документов');
  const unlock = await lockIssue(db,b.id);
  let id: string;
  try {
    ({id} = await submit({issues:[a.id,b.id]},{kind:'edit',fields:{labels:['проверено']}}));
    await waitForRetry(db,id,1);
    const cancelled = await response<Task>(await request(admin,'/bulk/tasks/' + id + '/cancel','POST',{}),200);
    assert.equal(cancelled.state,'cancelled');
    assert.equal(cancelled.succeeded,1);
    assert.equal(cancelled.processed,1);
    await response<Task>(await request(admin,'/bulk/tasks/' + id + '/cancel','POST',{}),200);
  } finally {
    await unlock();
  }
  assert.equal((await finish(id)).state,'cancelled');
  assert.deepEqual((await response<Issue>(await request(admin,'/issues/' + a.key),200)).labels,['проверено']);
  assert.deepEqual((await response<Issue>(await request(admin,'/issues/' + b.key),200)).labels,[]);
  assert.equal((await db.pool.query("SELECT 1 FROM outbox_events WHERE type='bulk.completed' AND payload->>'taskId'=$1",[id])).rowCount,1);
});

test('bulk stops queued writes when the submitting token is revoked during a retry', async t => {
  const {create,finish,request,admin,base,db} = await fixture(t);
  const item = await create('Отложить отгрузку на понедельник');
  const token = await response<{secret:string; id:string}>(await request(
    admin,'/profile/tokens','POST',{name:'Операции склада',scopes:['write']},
  ),201);
  const unlock = await lockIssue(db,item.id);
  let task: Task;
  try {
    task = await response<Task>(await fetch(base + '/bulk/tasks',{
      method:'POST',headers:{authorization:'Bearer '+token.secret,'content-type':'application/json'},
      body:JSON.stringify({selection:{issues:[item.id]},operation:{kind:'edit',fields:{labels:['в работе']}}}),
    }),202);
    await waitForRetry(db,task.id,0);
    await response(await request(admin,'/profile/tokens/' + token.id,'DELETE'),204);
  } finally {
    await unlock();
  }
  const done = await finish(task.id);
  assert.equal(done.succeeded,0);
  assert.equal(done.results[0]?.errorCode,'UNAUTHENTICATED');
  assert.deepEqual((await response<Issue>(await request(admin,'/issues/' + item.key),200)).labels,[]);
});

test('bulk resumes on another replica after a lock retry without replaying the committed item', async t => {
  const {app,create,submit,finish,db} = await fixture(t);
  const a = await create('Пересчитать остатки по складу');
  const b = await create('Обработать возвраты за неделю');
  const unlock = await lockIssue(db,b.id);
  let task: Task;
  try {
    task = await submit({issues:[a.id,b.id]},{kind:'edit',fields:{title:'Закрыть сверку отгрузки'}},false);
    await waitForRetry(db,task.id,1);
    await app.get(BulkOperationWorker).onModuleDestroy();
  } finally {
    await unlock();
  }
  const replica = await createApp();
  try {
    await replica.listen(0,'127.0.0.1');
    const done = await finish(task.id);
    assert.equal(done.succeeded,2);
    assert.equal((await db.pool.query("SELECT 1 FROM issue_history WHERE field='title' AND issue_id=ANY($1::uuid[])",[[a.id,b.id]])).rowCount,2);
    assert.equal((await db.pool.query("SELECT 1 FROM outbox_events WHERE type='bulk.completed' AND payload->>'taskId'=$1",[task.id])).rowCount,1);
  } finally {
    await replica.close();
  }
});

test('bulk transition records required screen fields and leaves failing work items unchanged', async t => {
  const f = await fixture(t);
  const a = await f.create('Подготовить документы для претензии');
  const b = await f.create('Уточнить дату отправки претензии');
  const {statuses} = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const done = statuses.find(status => status.category === 'done')!;
  const {rows:[screen]} = await f.db.pool.query<{id:string}>(
    'INSERT INTO issue_screens(name,tabs,required) VALUES($1,$2,$3) RETURNING id',
    ['Результат рассмотрения',JSON.stringify([{id:randomUUID(),name:'Сроки',fields:['dueDate']}]),['dueDate']],
  );
  const path = '/projects/' + f.main.id + '/workflow';
  const {live,version} = await response<WorkflowState>(await f.request(f.admin,path),200);
  live.workflows[0]!.transitions.find(edge => edge.to === done.id)!.screenId = screen!.id;
  const draft = await response<WorkflowState>(await f.request(f.admin,path+'/draft','PUT',{version,scheme:live}),200);
  await response(await f.request(f.admin,path+'/publish','POST',{version:draft.version}),200);
  const task = await f.submit({issues:[a.id,b.id]},{
    kind:'transition',statusId:done.id,
    overrides:{[a.id.toUpperCase()]:{statusId:done.id,fields:{dueDate:'2027-04-12'}}},
  });
  const report = await f.finish(task.id);
  assert.equal(report.succeeded,1);
  assert.deepEqual(report.results.map(result => result.errorCode),[undefined,'WORKFLOW_REQUIRED_FIELD']);
  const load = (key: string) => f.request(f.admin,'/issues/'+key).then(res => response<Issue>(res,200));
  const changed = await load(a.key);
  assert.equal(changed.statusId,done.id);
  assert.equal(changed.dueDate,'2027-04-12');
  assert.equal((await load(b.key)).statusId,b.statusId);
});

test('bulk search respects unreadable saved filters and OpenAPI describes task routes and scopes', async t => {
  const {create,request,admin,member,base} = await fixture(t);
  const a = await create('Сверить оригинал накладной перевозчика');
  const filter = await response<{id:string}>(await request(admin,'/query/filters','POST',{
    name:'Частный список отгрузки',q:'key = '+a.key,share:{kind:'private'},
  }),201);
  const selection = {tql:'key = '+a.key,filterId:filter.id};
  await rejected(await request(member,'/bulk/selection','POST',selection),404,'NOT_FOUND');
  const preview = await response<BulkSelectionPreview>(await request(admin,'/bulk/selection','POST',selection),200);
  assert.deepEqual(preview.items.map(t => t.id),[a.id]);
  assert.equal(preview.canSuppress,true);
  type ApiMethod = {responses:Record<string,unknown>; 'x-token-scopes': string[]};
  const spec = await response<{paths:Record<string,Record<string,ApiMethod>>}>(await fetch(base+'/openapi.json'),200);
  for (const [path,method,status,scope] of [
    ['/bulk/tasks','post','202','write'],
    ['/bulk/tasks/{taskId}','get','200','read'],
    ['/bulk/tasks/{taskId}/cancel','post','200','write'],
    ['/bulk/selection','post','200','read'],
    ['/bulk/create','post','201','write'],
    ['/bulk/fetch','post','200','read'],
  ] as const) {
    const op = spec.paths[path]?.[method];
    assert.ok(op?.responses[status],path);
    assert.ok(op['x-token-scopes'].includes(scope),path);
  }
});

test('bulk rechecks queued sessions and work item locations after a lock retry', async t => {
  const {create,project,submit,finish,request,admin,member,db} = await fixture(t);
  const a = await create('Проверить маршрут курьера');
  const b = await create('Зафиксировать новое место отгрузки');
  const destination = await project('MOVE');
  const {types} = await response<IssueOptions>(await request(admin,'/projects/'+destination.id+'/issue-options'),200);
  const unlock = await lockIssue(db,a.id);
  let move: Task;
  let revoked: Task;
  try {
    move = await submit({issues:[a.id,b.id]},{kind:'edit',fields:{labels:['принято']}});
    revoked = await submit({issues:[a.id]},{kind:'watch'},true,member);
    await waitForRetry(db,move.id,0);
    await waitForRetry(db,revoked.id,0);
    await response(await request(admin,'/issues/'+b.key+'/move','POST',{
      projectId:destination.id,typeId:types.find(type => type.isDefault)!.id,
    }),200);
    await db.pool.query('UPDATE users SET active=false WHERE id=$1',[member.id]);
  } finally {
    await unlock();
  }
  const result = await finish(move.id);
  assert.equal(result.succeeded,1);
  assert.deepEqual(result.results.map(r => r.errorCode),[undefined,'NOT_FOUND']);
  const moved = await response<Issue>(await request(admin,'/issues/'+b.key),200);
  assert.equal(moved.projectId,destination.id);
  assert.deepEqual(moved.labels,[]);
  for (let attempt=0; attempt<120; attempt+=1) {
    const {rows:[state]} = await db.pool.query<{state:string;error_code:string|null}>(`
      SELECT t.state,i.error_code FROM bulk_tasks t JOIN bulk_task_items i ON i.task_id=t.id WHERE t.id=$1`,[revoked.id]);
    if (state?.state === 'completed') {
      assert.equal(state.error_code,'UNAUTHENTICATED');
      return;
    }
    await delay(40);
  }
  assert.fail('Disabled actor task did not report its result');
});


test('bulk reports an exhausted lock timeout and advances to the following work item', async t => {
  const f = await fixture(t);
  const a = await f.create('Проверить первый груз');
  const b = await f.create('Согласовать спорную накладную');
  const c = await f.create('Закрыть последнюю поставку');
  const unlock = await lockIssue(f.db,b.id);
  try {
    const task = await f.submit({issues:[a.id,b.id,c.id]},{kind:'edit',fields:{labels:['принято']}});
    await waitForRetry(f.db,task.id,1);
    // The first timeout was real. Advance the retry clock to test exhaustion within the fixture deadline.
    await f.db.pool.query('UPDATE bulk_tasks SET attempts=5,ready_at=now() WHERE id=$1',[task.id]);
    const done = await f.finish(task.id);
    assert.equal(done.state,'completed');
    assert.equal(done.processed,3);
    assert.equal(done.succeeded,2);
    assert.deepEqual(done.results.map(row => row.errorCode),[undefined,'BULK_ITEM_LOCK_TIMEOUT',undefined]);
  } finally {
    await unlock();
  }
  const last = await response<Issue>(await f.request(f.admin,'/issues/'+c.key),200);
  assert.deepEqual(last.labels,['принято']);
});

test('concurrent admissions cap active jobs per owner and an independent owner gets a turn', async t => {
  const f = await fixture(t);
  const a = await f.create('Очередь склада');
  const b = await f.create('Независимая сверка');
  const unlock = await lockIssue(f.db,a.id);
  try {
    const body = {selection:{issues:[a.id]},operation:{kind:'edit',fields:{labels:['сверено']}}};
    const replies = await Promise.all(Array.from({length:8},() => f.request(f.member,'/bulk/tasks','POST',body)));
    assert.deepEqual(replies.map(res => res.status).sort(),[202,202,202,429,429,429,429,429]);
    for (const res of replies) {
      if (res.status === 429) await rejected(res,429,'BULK_TASK_LIMIT');
      else await res.json();
    }
    const other = await f.submit({issues:[b.id]},{kind:'watch'});
    assert.equal((await f.finish(other.id)).succeeded,1);
    assert.equal((await f.db.pool.query(
      "SELECT 1 FROM bulk_tasks WHERE actor_id=$1 AND state IN ('queued','running')",[f.member.id],
    )).rowCount,3);
  } finally {
    await unlock();
  }
});

test('bulk edits labels in four modes against each work item’s current values', async t => {
  const f = await fixture(t);
  const a = await f.create('Сверить этикетки на коробках');
  const b = await f.create('Проверить штрихкоды');
  const path = (item: Issue) => '/issues/'+item.key;
  await response(await f.request(f.admin,path(a),'PATCH',{labels:['склад','сохранить']}),200);
  await response(await f.request(f.admin,path(b),'PATCH',{labels:['отгрузка','сохранить']}),200);
  const load = (item: Issue) => f.request(f.admin,path(item)).then(res => response<Issue>(res,200));
  for (const [mode,values,expectedA,expectedB] of [
    ['add',['сверка','сохранить'],['склад','сохранить','сверка'],['отгрузка','сохранить','сверка']],
    ['remove',['склад','сверка'],['сохранить'],['отгрузка','сохранить']],
    ['replace',['готово'],['готово'],['готово']],
    ['clear',undefined,[],[]],
  ] as const) {
    const task = await f.submit({issues:[a.id,b.id]},{kind:'edit',collections:{labels:{mode,values}}});
    assert.equal((await f.finish(task.id)).succeeded,2);
    assert.deepEqual((await load(a)).labels,expectedA);
    assert.deepEqual((await load(b)).labels,expectedB);
  }
  await rejected(await f.request(f.admin,'/bulk/tasks','POST',{
    selection:{issues:[a.id]},operation:{kind:'edit',fields:{labels:['старые']},collections:{labels:{mode:'clear'}}},
  }),400,'INVALID_INPUT');
});


test('bulk retention expires terminal tasks and their items while preserving active or recent jobs', async t => {
  const f = await fixture(t);
  const a = await f.create('Проверить историю фоновой операции');
  const old = await f.finish((await f.submit({issues:[a.id]},{kind:'watch'})).id);
  const fresh = await f.finish((await f.submit({issues:[a.id]},{kind:'unwatch'})).id);
  await f.app.get(BulkOperationWorker).onModuleDestroy();
  const active = await f.submit({issues:[a.id]},{kind:'watch'});
  await f.db.pool.query("UPDATE bulk_tasks SET updated_at=now()-interval '31 days' WHERE id=ANY($1)",[[old.id,active.id]]);
  // Restart to trigger the normal startup cleanup.
  const replica = await createApp();
  try {
    await replica.listen(0,'127.0.0.1');
    for (let i=0; i<50; i++) {
      if (!(await f.db.pool.query('SELECT 1 FROM bulk_tasks WHERE id=$1',[old.id])).rowCount) break;
      await delay(25);
    }
    assert.equal((await f.db.pool.query('SELECT 1 FROM bulk_tasks WHERE id=$1',[old.id])).rowCount,0);
    assert.equal((await f.db.pool.query('SELECT 1 FROM bulk_task_items WHERE task_id=$1',[old.id])).rowCount,0);
    assert.equal((await f.db.pool.query('SELECT 1 FROM bulk_tasks WHERE id=ANY($1)',[[fresh.id,active.id]])).rowCount,2);
  } finally {
    await replica.close();
  }
});

test('bulk recovery reports unstarted rows when an interrupted creation lease expires', async t => {
  const f = await fixture(t);
  const first = await f.create('Поставка уже зарегистрирована');
  await f.finish((await f.submit({issues:[first.id]},{kind:'watch'})).id);
  const id = randomUUID();
  await f.db.pool.query(`
    WITH task AS (
      INSERT INTO bulk_tasks(id,actor_id,credential,kind,notify,state,total,processed,succeeded,ready_at)
      VALUES($1,$2,'{}','create',true,'running',2,1,1,now()-interval '1 minute') RETURNING id
    )
    INSERT INTO bulk_task_items(task_id,item_index,issue_id,project_id)
      SELECT id,0,$3::uuid,$4::uuid FROM task UNION ALL SELECT id,1,NULL,NULL FROM task`,
  [id,f.admin.id,first.id,first.projectId]);
  const done = await f.finish(id);
  assert.equal(done.state,'failed');
  assert.equal(done.succeeded,1);
  assert.equal(done.processed,2);
  assert.deepEqual(done.results,[{index:0,key:first.key},{index:1,errorCode:'BULK_CREATE_INTERRUPTED'}]);
  const events = await f.db.pool.query("SELECT 1 FROM outbox_events WHERE type='bulk.completed' AND payload->>'taskId'=$1",[id]);
  assert.equal(events.rowCount,1);
});
