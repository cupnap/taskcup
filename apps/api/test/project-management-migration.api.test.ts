import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {ProjectManagementMigrationWorker} from '../src/modules/issue-ops/management-migration';
import {IssueMoves} from '../src/modules/issue-ops/move';
import {ProjectManagementBatch} from '../src/modules/issue-ops/management-batch';
import {AccessService} from '../src/core';
import {issueFixture,response,rejected} from './issues-fixture';

test('team to company migration moves parents and subtasks once and retains their original links', async t=> {
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE projects SET management='team' WHERE id=$1",[f.main.id]);
  const target = await f.project('TARGET');
  const url = `/projects/${f.main.id}/management-migrations`;
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Сверить пустые контейнеры'}),201);
  const options = await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.admin,f.options),200);
  const subtask = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Получить подпись кладовщика',parentId:issue.id,typeId:options.types.find(type=>type.subtask)!.id,
  }),201);
  await rejected(await f.request(f.viewer,url,'POST',{targetProjectId:target.id}),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,url,'POST',{targetProjectId:'!'}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,url,'POST',{targetProjectId:randomUUID()}),404,'NOT_FOUND');
  const job = await response<{id:string;total:number}>(await f.request(f.admin,url,'POST',{targetProjectId:target.id}),202);
  assert.equal(job.total,2);
  let state = '';
  for (let attempt=0; attempt<60; attempt++) {
    const jobState = await response<{state:string;processed:number;errorCode?:string}>(await f.request(f.admin,url+'/'+job.id),200);
    state = jobState.state;
    assert.notEqual(state,'failed',JSON.stringify(jobState));
    if (state==='completed') { assert.equal(jobState.processed,2); break; }
    await delay(100);
  }
  assert.equal(state,'completed');
  const current = await response<Issue>(await f.request(f.admin,'/issues/'+issue.key),200);
  const child = await response<Issue>(await f.request(f.admin,'/issues/'+subtask.key),200);
  assert.equal(current.projectId,target.id);
  assert.equal(child.projectId,target.id);
  assert.equal(child.parentId,current.id);
  const {rows} = await f.db.pool.query<{count:number}>(`SELECT count(*)::int AS count FROM outbox_events
    WHERE type='projects.migration.completed' AND payload->>'jobId'=$1`,[job.id]);
  assert.equal(rows[0]?.count,1);
});

test('project migration pauses after a queued actor loses access and resumes with a different administrator', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const source = await response<{id:string}>(await f.request(f.admin,'/projects','POST',{
    key:'TRANSFER',name:'Перенос складских задач',management:'team',templateId:'kanban',
  }),201);
  const target = await f.project('YEARD');
  await f.db.pool.query(`INSERT INTO project_members VALUES ($1,$3,'admin'),($2,$3,'admin')`,[source.id,target.id,f.member.id]);
  const list = `/projects/${source.id}/issues`;
  const first = await response<Issue>(await f.request(f.admin,list,'POST',{title:'Пересчитать остатки на складе'}),201);
  const second = await response<Issue>(await f.request(f.admin,list,'POST',{title:'Перевыставить заказ'}),201);
  const url = `/projects/${source.id}/management-migrations`;
  const worker = f.app.get(ProjectManagementMigrationWorker);
  await worker.onModuleDestroy();
  const {id} = await response<{id:string}>(await f.request(f.admin,url,'POST',{targetProjectId:target.id}),202);
  assert.equal(await worker['transferBatch'](1),true);
  assert.equal((await response<Issue>(await f.request(f.member,'/issues/'+first.key),200)).projectId,target.id);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.admin.id]);
  assert.equal(await worker['transferBatch'](),true);
  const status = () => f.request(f.member,url+'/'+id).then(r=>response<{state:string;processed:number}>(r,200));
  for (let attempt=0; attempt<40 && (await status()).state!=='failed'; attempt++) await delay(50);
  assert.deepEqual(Object.fromEntries(Object.entries(await status()).filter(([key])=>['state','processed'].includes(key))),
    {state:'failed',processed:1});
  assert.equal((await response<Issue>(await f.request(f.member,'/issues/'+second.key),200)).projectId,source.id);
  await response(await f.request(f.member,url+'/'+id+'/retry','POST',{}),200);
  assert.equal(await worker['transferBatch'](),true);
  assert.equal(await worker['transferBatch'](),true);
  assert.equal((await status()).state,'completed');
  assert.equal((await status()).processed,2);
  assert.equal((await response<Issue>(await f.request(f.member,'/issues/'+second.key),200)).projectId,target.id);
});

test('project migration includes late subtasks with their parents and leaves later independent work in place', async t=> {
  const f = await issueFixture(t);
  const worker = f.app.get(ProjectManagementMigrationWorker);
  await worker.onModuleDestroy();
  await f.db.pool.query("UPDATE projects SET management='team' WHERE id=$1",[f.main.id]);
  const target = await f.project('BAY');
  const url = `/projects/${f.main.id}/management-migrations`;
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Согласовать размещение на складе'}),201);
  const job = await response<{id:string;total:number}>(await f.request(f.admin,url,'POST',{targetProjectId:target.id}),202);
  assert.equal(job.total,1);
  const options = await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.admin,f.options),200);
  const child = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Подтвердить наличие места',typeId:options.types.find(type=>type.subtask)!.id,parentId:issue.id,
  }),201);
  const later = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Поздняя независимая задача'}),201);
  assert.equal(await worker['transferBatch'](),true);
  assert.equal(await worker['transferBatch'](),true);
  const result = await response<{state:string;processed:number;total:number}>(await f.request(f.admin,url+'/'+job.id),200);
  assert.equal(result.state,'completed');
  assert.equal(result.total,2);
  assert.equal(result.processed,2);
  assert.equal((await response<Issue>(await f.request(f.admin,'/issues/'+child.key),200)).projectId,target.id);
  assert.equal((await response<Issue>(await f.request(f.admin,'/issues/'+later.key),200)).projectId,f.main.id);
});

test('project migration moves a later-created epic first without skipping earlier stories', async t=> {
  const f = await issueFixture(t);
  const worker = f.app.get(ProjectManagementMigrationWorker);
  await worker.onModuleDestroy();
  await f.db.pool.query("UPDATE projects SET management='team' WHERE id=$1",[f.main.id]);
  const target = await f.project('NORTH');
  const options = await response<{types:{id:string;name:string;epic:boolean}[]}>(await f.request(f.admin,f.options),200);
  const storyType = options.types.find(type=>type.name==='История')!.id;
  const epicType = options.types.find(type=>type.epic)!.id;
  const create = (title:string,typeId:string) => f.request(f.admin,f.list,'POST',{title,typeId}).then(res=>response<Issue>(res,201));
  const story = await create('Согласовать перевозку',storyType);
  const independent = await create('Проверить справочник станций',storyType);
  const epic = await create('Подготовить железнодорожную поставку',epicType);
  await response<Issue>(await f.request(f.admin,'/issues/'+story.key,'PATCH',{parentId:epic.id}),200);
  const url = `/projects/${f.main.id}/management-migrations`;
  const job = await response<{id:string}>(await f.request(f.admin,url,'POST',{targetProjectId:target.id}),202);
  const read = (key:string) => f.request(f.admin,'/issues/'+key).then(res=>response<Issue>(res,200));
  assert.equal(await worker['transferBatch'](),true);
  assert.equal((await read(epic.key)).projectId,target.id);
  assert.equal((await read(story.key)).projectId,target.id);
  assert.equal((await read(story.key)).parentId,epic.id);
  assert.equal(await worker['transferBatch'](),true);
  const progress = await response<{state:string;processed:number;total:number}>(await f.request(f.admin,url+'/'+job.id),200);
  assert.deepEqual([progress.state,progress.processed,progress.total],['completed',3,3]);
  assert.equal((await read(story.key)).parentId,epic.id);
  assert.equal((await read(story.key)).projectId,target.id);
  assert.equal((await read(independent.key)).projectId,target.id);
});

test('project migration leaves a story in place when its parent is archived or outside the snapshot', async t=> {
  const f = await issueFixture(t);
  const worker = f.app.get(ProjectManagementMigrationWorker);
  await worker.onModuleDestroy();
  await f.db.pool.query("UPDATE projects SET management='team' WHERE id=$1",[f.main.id]);
  const target = await f.project('BORDER');
  const options = await response<{types:{id:string;epic:boolean}[]}>(await f.request(f.admin,f.options),200);
  const epicType = options.types.find(type=>type.epic)!.id;
  const story = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Согласовать проверку кабеля'}),201);
  const url = `/projects/${f.main.id}/management-migrations`;
  const enqueue = () => f.request(f.admin,url,'POST',{targetProjectId:target.id}).then(r=>response<{id:string}>(r,202));
  const early = await enqueue();
  const epic = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Перевезти партию кабеля',typeId:epicType}),201);
  await response<Issue>(await f.request(f.admin,'/issues/'+story.key,'PATCH',{parentId:epic.id}),200);
  const checkFailure = async (id:string,code:string) => {
    assert.equal(await worker['transferBatch'](),true);
    const result = await response<{state:string;errorCode:string;processed:number}>(await f.request(f.admin,url+'/'+id),200);
    assert.deepEqual([result.state,result.errorCode,result.processed],['failed',code,0]);
    const current = await response<Issue>(await f.request(f.admin,'/issues/'+story.key),200);
    assert.equal(current.projectId,f.main.id);
    const {rows:[stored]} = await f.db.pool.query<{parent_id:string}>('SELECT parent_id FROM issues WHERE id=$1',[story.id]);
    assert.equal(stored?.parent_id,epic.id);
  };
  await checkFailure(early.id,'PROJECT_MIGRATION_PARENT_OUTSIDE_SNAPSHOT');
  await f.db.pool.query('UPDATE issues SET archived_at=statement_timestamp() WHERE id=$1',[epic.id]);
  await checkFailure((await enqueue()).id,'PROJECT_MIGRATION_INACTIVE_PARENT');
});

test('a poisoned migration backs off, lets another job complete, and eventually fails safely', async t => {
  const f = await issueFixture(t);
  const worker = f.app.get(ProjectManagementMigrationWorker);
  await worker.onModuleDestroy();
  const source = await f.project('SECOND');
  const targets = [await f.project('FIRSTDST'),await f.project('SECONDDST')];
  await f.db.pool.query("UPDATE projects SET management='team' WHERE id=ANY($1::uuid[])",[[f.main.id,source.id]]);
  for (const [index,project] of [f.main,source].entries())
    await response(await f.request(f.admin,`/projects/${project.id}/issues`,'POST',{title:'Проверка поставки '+index}),201);
  await f.db.pool.query(`CREATE FUNCTION reject_first_transfer() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.project_id='${f.main.id}' THEN RAISE EXCEPTION 'internal fixture details'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_first_transfer AFTER INSERT ON issue_ops_key_aliases FOR EACH ROW EXECUTE FUNCTION reject_first_transfer()`);
  const jobs = [];
  for (const [index,project] of [f.main,source].entries()) jobs.push(await response<{id:string}>(
    await f.request(f.admin,`/projects/${project.id}/management-migrations`,'POST',{targetProjectId:targets[index]!.id}),202));
  const [first,second] = jobs as [{id:string},{id:string}];
  // Projects with equal turns are ordered by id; give the poisoned project the first turn.
  await f.db.pool.query('UPDATE project_management_migration_owners SET last_dispatch=-1 WHERE project_id=$1',[f.main.id]);
  const read = async (id:string) => (await f.db.pool.query(
    'SELECT * FROM project_management_migrations WHERE id=$1',[id])).rows[0]!;
  assert.equal(await worker['transferBatch']().catch(()=>false),true,'a failed batch must be recorded');
  assert.equal((await read(first.id)).attempts,1);
  assert.ok((await read(first.id)).ready_at > new Date());
  for (let i=0; i<4 && (await read(second.id)).state!=='completed'; i++) await worker['transferBatch']();
  assert.equal((await read(second.id)).state,'completed');
  for (let i=1; i<8; i++) {
    await f.db.pool.query('UPDATE project_management_migrations SET ready_at=now() WHERE id=$1',[first.id]);
    assert.equal(await worker['transferBatch'](),true);
  }
  const failed = await read(first.id);
  assert.deepEqual([failed.state,failed.processed,failed.error_code],['failed',0,'PROJECT_MIGRATION_BATCH_FAILED']);
  assert.equal((await f.db.pool.query('SELECT FROM issue_ops_key_aliases WHERE project_id=$1',[f.main.id])).rowCount,0);
});

test('a migration transfers multiple work items atomically and resumes after a partial write fails', async t => {
  const f = await issueFixture(t);
  const worker = f.app.get(ProjectManagementMigrationWorker);
  await worker.onModuleDestroy();
  await f.db.pool.query("UPDATE projects SET management='team' WHERE id=$1",[f.main.id]);
  const target = await f.project('BATCHDST');
  const options = await response<{types:{id:string;subtask:boolean;epic:boolean}[]}>(await f.request(f.admin,f.options),200);
  const create = (title:string, fields = {}) => f.request(f.admin,f.list,'POST',{title,...fields}).then(res=>response<Issue>(res,201));
  const story = await create('Оформить накладную');
  const epic = await create('Поставка на склад',{typeId:options.types.find(type=>type.epic)!.id});
  await response(await f.request(f.admin,'/issues/'+story.key,'PATCH',{parentId:epic.id}),200);
  const subtask = await create('Сверить штрихкод',{typeId:options.types.find(type=>type.subtask)!.id,parentId:story.id});
  const other = await create('Согласовать график работы');
  await response(await f.request(f.admin,'/issues/'+other.key+'/links','POST',{type:'relates',targetKey:story.key}),201);
  await response(await f.request(f.admin,'/issues/'+story.key+'/comments','POST',{body:'Накладная согласована'}),201);
  await f.db.pool.query(`CREATE SEQUENCE transfer_write_count;
    CREATE FUNCTION fail_transfer_once() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF nextval('transfer_write_count')=2 THEN RAISE EXCEPTION 'fixture write failed'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER fail_transfer_once AFTER INSERT ON issue_ops_key_aliases FOR EACH ROW EXECUTE FUNCTION fail_transfer_once()`);
  const url = `/projects/${f.main.id}/management-migrations`;
  const job = await response<{id:string}>(await f.request(f.admin,url,'POST',{targetProjectId:target.id}),202);
  const progress = () => f.request(f.admin,url+'/'+job.id).then(r=>response<{processed:number}>(r,200));
  assert.equal(await worker['transferBatch']().catch(()=>false),true);
  assert.equal((await progress()).processed,0,'the entire failed batch rolls back');
  assert.equal((await f.db.pool.query('SELECT FROM issue_ops_key_aliases WHERE project_id=$1',[f.main.id])).rowCount,0);
  await f.db.pool.query('UPDATE project_management_migrations SET ready_at=now() WHERE id=$1',[job.id]);
  assert.equal(await worker['transferBatch'](),true);
  assert.equal((await progress()).processed,4,'one batch moves multiple issues');
  for (const [item,parentId] of [[epic,null],[story,epic.id],[subtask,story.id],[other,null]] as const) {
    const current = await response<Issue>(await f.request(f.admin,'/issues/'+item.key),200);
    assert.deepEqual([current.id,current.projectId,current.parentId],[item.id,target.id,parentId]);
  }
  assert.equal((await f.db.pool.query('SELECT FROM issue_ops_key_aliases WHERE project_id=$1',[f.main.id])).rowCount,4);
  assert.equal((await f.db.pool.query('SELECT FROM issue_links WHERE source_id=$1 OR target_id=$1',[story.id])).rowCount,1);
  assert.equal((await f.db.pool.query('SELECT FROM issue_comments WHERE issue_id=$1',[story.id])).rowCount,1);
});

test('a migration stops when either project enters trash, then resumes from its committed batch', async t => {
  const f = await issueFixture(t);
  const worker = f.app.get(ProjectManagementMigrationWorker);
  await worker.onModuleDestroy();
  const operator = await f.user('Администратор площадки');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[operator.id]);
  await f.db.pool.query("UPDATE projects SET management='team' WHERE id=$1",[f.main.id]);
  const target = await f.project('RESTORE');
  const items = [];
  for (const title of ['Проверить приёмку','Сверить накладную','Закрыть смену'])
    items.push(await response<Issue>(await f.request(f.admin,f.list,'POST',{title}),201));
  const url = `/projects/${f.main.id}/management-migrations`;
  const job = await response<{id:string}>(await f.request(f.admin,url,'POST',{targetProjectId:target.id}),202);
  const status = url+'/'+job.id;
  for (const [index,project] of [f.main,target].entries()) {
    assert.equal(await worker['transferBatch'](1),true);
    const trash = `/projects/${project.id}/trash`;
    await response(await f.request(operator,trash,'POST',{}),204);
    assert.equal(await worker['transferBatch'](),true);
    await rejected(await f.request(f.admin,status),404,'NOT_FOUND');
    const {rows:[stored]} = await f.db.pool.query<{state:string;processed:number;error_code:string}>(
      'SELECT state,processed,error_code FROM project_management_migrations WHERE id=$1',[job.id]);
    assert.deepEqual(stored,{state:'failed',processed:index+1,error_code:'NOT_FOUND'});
    await response(await f.request(operator,trash,'DELETE'),204);
    await response(await f.request(f.admin,status+'/retry','POST',{}),200);
  }
  assert.equal(await worker['transferBatch'](),true);
  assert.equal(await worker['transferBatch'](),true);
  const result = await response<{state:string;processed:number;total:number}>(await f.request(f.admin,status),200);
  assert.deepEqual([result.state,result.processed,result.total],['completed',3,3]);
  for (const item of items) {
    const current = await response<Issue>(await f.request(f.admin,'/issues/'+item.key),200);
    assert.deepEqual([current.id,current.projectId],[item.id,target.id]);
  }
  const {rows:[aliases]} = await f.db.pool.query<{count:number;distinct:number}>(
    'SELECT count(*)::int,count(DISTINCT issue_id)::int AS distinct FROM issue_ops_key_aliases WHERE project_id=$1',[f.main.id]);
  assert.deepEqual(aliases,{count:3,distinct:3});
});

test('batched migration preserves restricted hierarchy and applies field defaults with one completion event', async t => {
  const f = await issueFixture(t);
  const worker = f.app.get(ProjectManagementMigrationWorker);
  await worker.onModuleDestroy();
  await f.db.pool.query("UPDATE projects SET management='team' WHERE id=$1",[f.main.id]);
  const target = await f.project('CONF');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member'),($1,$3,'viewer')",[target.id,f.member.id,f.viewer.id]);
  const {rows:[sourceLevel]} = await f.db.pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
    VALUES($1,'Складская комиссия',ARRAY['role:admin','role:member']) RETURNING id`,[f.main.id]);
  const {rows:[targetLevel]} = await f.db.pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
    VALUES($1,'Центральная комиссия',ARRAY['role:admin']) RETURNING id`,[target.id]);
  const {rows:fields} = await f.db.pool.query<{id:string;kind:string;default_value:unknown}>(`INSERT INTO
    customfield_definitions(name,kind,owner_project_id,default_value,required)
    VALUES('Номер поставки','number',$1,'25',true),('Метки проверки','labels',$1,'["приёмка","эксплуатация"]',false)
    RETURNING id,kind,default_value`,[target.id]);
  const options = await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.admin,f.options),200);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Проверить конфиденциальную накладную',assigneeId:f.member.id,securityLevelId:sourceLevel!.id,
  }),201);
  const child = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Сверить стоимость хранения',typeId:options.types.find(type=>type.subtask)!.id,parentId:issue.id,
  }),201);
  const worklog = await response<{id:string}>(await f.request(f.admin,'/issues/'+child.key+'/worklogs','POST',{
    seconds:'1h',startedAt:'2026-11-20T09:00:00Z',
  }),201);
  const u = `/projects/${f.main.id}/management-migrations`;
  await rejected(await f.request(f.admin,u,'POST',{targetProjectId:target.id}),409,'PROJECT_MIGRATION_SECURITY_REQUIRED');
  const job = await response<{id:string}>(await f.request(f.admin,u,'POST',{
    targetProjectId:target.id,securityLevelMappings:{[sourceLevel!.id]:targetLevel!.id},
  }),202);
  assert.equal(await worker['transferBatch'](),true);
  assert.equal(await worker['transferBatch'](),true);
  const read = (item:Issue) => f.request(f.admin,'/issues/'+item.key).then(r=>response<Issue>(r,200));
  const moved = await read(issue);
  assert.equal(moved.projectId,target.id);
  assert.equal(moved.assigneeId,null);
  assert.equal((await read(child)).parentId,issue.id);
  for (const item of [issue,child]) {
    const current = await read(item);
    assert.deepEqual(current.extensions?.customFields,Object.fromEntries(fields.map(field=>[field.id,field.default_value])));
    await rejected(await f.request(f.member,'/issues/'+item.key),404,'NOT_FOUND');
  }
  const {rows} = await f.db.pool.query<{security_level_id:string}>(
    'SELECT security_level_id FROM issues WHERE id=ANY($1::uuid[])',[[issue.id,child.id]]);
  assert.deepEqual(rows.map(row=>row.security_level_id),[targetLevel!.id,targetLevel!.id]);
  assert.equal((await f.db.pool.query('SELECT FROM issue_watchers WHERE issue_id=$1 AND user_id=$2',[issue.id,f.member.id])).rowCount,0);
  assert.deepEqual((await f.db.pool.query(
    'SELECT project_id,seconds FROM worklog_entries WHERE id=$1',[worklog.id])).rows,[{project_id:target.id,seconds:3600}]);
  assert.equal((await f.db.pool.query(`SELECT FROM outbox_events WHERE type='customfields.values.changed'
    AND payload->>'issueId'=ANY($1::text[])`,[[issue.id,child.id]])).rowCount,0);
  assert.equal((await f.db.pool.query(`SELECT FROM outbox_events WHERE type='projects.migration.completed'
    AND payload->>'jobId'=$1`,[job.id])).rowCount,1);
});

test('project migration retains a readable parent in a third project and waits for access to be restored', async t => {
  const f = await issueFixture(t);
  const worker = f.app.get(ProjectManagementMigrationWorker);
  await worker.onModuleDestroy();
  await f.db.pool.query("UPDATE projects SET management='team' WHERE id=$1",[f.main.id]);
  const target = await f.project('LOGISTICS');
  const external = await f.project('PARENT',f.member);
  const epics = await response<{types:{id:string;epic:boolean}[]}>(
    await f.request(f.member,`/projects/${external.id}/issue-options`),200);
  const epic = await response<Issue>(await f.request(f.member,`/projects/${external.id}/issues`,'POST',{
    title:'Обновить маршрут региональной доставки',typeId:epics.types.find(type=>type.epic)!.id,
  }),201);
  const grant = () => f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[external.id,f.admin.id]);
  await grant();
  const item = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Подготовить путевой лист',parentId:epic.id}),201);
  const url = `/projects/${f.main.id}/management-migrations`;
  const job = await response<{id:string}>(await f.request(f.admin,url,'POST',{targetProjectId:target.id}),202);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[external.id,f.admin.id]);
  assert.equal(await worker['transferBatch'](),true);
  const status = url+'/'+job.id;
  const stopped = await response<{state:string;errorCode:string;processed:number}>(await f.request(f.admin,status),200);
  assert.deepEqual([stopped.state,stopped.errorCode,stopped.processed],['failed','NOT_FOUND',0]);
  await grant();
  await response(await f.request(f.admin,status+'/retry','POST',{}),200);
  assert.equal(await worker['transferBatch'](),true);
  assert.equal(await worker['transferBatch'](),true);
  const moved = await response<Issue>(await f.request(f.admin,'/issues/'+item.key),200);
  assert.deepEqual([moved.id,moved.projectId,moved.parentId],[item.id,target.id,epic.id]);
  assert.equal((await response<Issue>(await f.request(f.member,'/issues/'+epic.key),200)).projectId,external.id);
});

for (const stage of ['before allocation','after placement'] as const) {
  test(`ordinary issue creation in both projects continues ${stage} during migration`, async t => {
    const f = await issueFixture(t);
    const worker = f.app.get(ProjectManagementMigrationWorker);
    await worker.onModuleDestroy();
    await f.db.pool.query("UPDATE projects SET management='team' WHERE id=$1",[f.main.id]);
    const target = await f.project('ALLOC');
    await response(await f.request(f.admin,f.list,'POST',{title:'Сверить поставку перед выделением ключей'}),201);
    await response(await f.request(f.admin,`/projects/${f.main.id}/management-migrations`,'POST',{targetProjectId:target.id}),202);
    let reached!:() => void;
    let release!:() => void;
    const staged = new Promise<void>(resolve=>{ reached=resolve; });
    const resume = new Promise<void>(resolve=>{ release=resolve; });
    const moves = f.app.get(IssueMoves);
    const pause = () => { reached(); return resume; };
    if (stage==='before allocation') {
      const clear = moves.clearProjectFields.bind(moves);
      t.mock.method(moves,'clearProjectFields',async (...args:Parameters<IssueMoves['clearProjectFields']>)=>{
        await pause();
        return clear(...args);
      });
    } else {
      const retain = moves.retainProjectMoveParticipants.bind(moves);
      t.mock.method(moves,'retainProjectMoveParticipants',async (...args:Parameters<IssueMoves['retainProjectMoveParticipants']>)=>{
        await pause();
        return retain(...args);
      });
    }
    const batch = worker['transferBatch']();
    await Promise.race([staged,batch.then(()=>{ throw new Error('Migration stopped before staging issue fields'); })]);
    const creations = Promise.all([
      f.request(f.admin,f.list,'POST',{title:'Новая заявка в исходном проекте'}).then(r=>response<Issue>(r,201)),
      f.request(f.admin,`/projects/${target.id}/issues`,'POST',{title:'Новая заявка в целевом проекте'}).then(r=>response<Issue>(r,201)),
    ]);
    try {
      assert.equal(await Promise.race([creations.then(()=>true),delay(1800,false)]),true,
        'ordinary creation must not wait for the migration batch to commit');
    } finally {
      release();
      await Promise.allSettled([batch,creations]);
    }
  });
}

test('project migration allocates unique keys with one database connection', async t => {
  const previous = process.env.DATABASE_POOL_SIZE;
  process.env.DATABASE_POOL_SIZE = '1';
  t.after(() => {
    if (previous===undefined) delete process.env.DATABASE_POOL_SIZE;
    else process.env.DATABASE_POOL_SIZE=previous;
  });
  const f = await issueFixture(t);
  const worker = f.app.get(ProjectManagementMigrationWorker);
  await worker.onModuleDestroy();
  await f.db.pool.query("UPDATE projects SET management='team' WHERE id=$1",[f.main.id]);
  const target = await f.project('SINGLE');
  const targetPath = `/projects/${target.id}/issues`;
  const source = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Сверить акт поставки'}),201);
  const existing = await response<Issue>(await f.request(f.admin,targetPath,'POST',{title:'Вести журнал поставок'}),201);
  await response(await f.request(f.admin,`/projects/${f.main.id}/management-migrations`,'POST',{targetProjectId:target.id}),202);
  assert.equal(await worker['transferBatch'](),true);
  assert.equal(await worker['transferBatch'](),true);
  const moved = await response<Issue>(await f.request(f.admin,'/issues/'+source.key),200);
  assert.equal(moved.projectId,target.id);
  assert.notEqual(moved.key,existing.key);
});

test('a project with a long migration takes turns with another project and keeps its one-active quota', async t => {
  const f = await issueFixture(t);
  const worker = f.app.get(ProjectManagementMigrationWorker);
  await worker.onModuleDestroy();
  const second = await f.project('ORDERS');
  const targets = [await f.project('SHIPDST'), await f.project('ORDERSDST')];
  await f.db.pool.query("UPDATE projects SET management='team' WHERE id=ANY($1::uuid[])",[[f.main.id,second.id]]);
  for (const title of ['Сверить накладные за март','Пересчитать паллеты в зоне А','Закрыть акт приёмки'])
    await response(await f.request(f.admin,f.list,'POST',{title}),201);
  await response(await f.request(f.admin,`/projects/${second.id}/issues`,'POST',{title:'Подтвердить заказ поставщика'}),201);
  const enqueue = (project:{id:string},target:{id:string}) =>
    f.request(f.admin,`/projects/${project.id}/management-migrations`,'POST',{targetProjectId:target.id});
  const long = await response<{id:string}>(await enqueue(f.main,targets[0]!),202);
  const short = await response<{id:string}>(await enqueue(second,targets[1]!),202);
  await rejected(await enqueue(f.main,targets[0]!),409,'CONFLICT');
  const read = async (id:string) => (await f.db.pool.query<{state:string;processed:number}>(
    'SELECT state,processed FROM project_management_migrations WHERE id=$1',[id])).rows[0]!;
  assert.equal(await worker['transferBatch'](1),true);
  assert.equal(await worker['transferBatch'](1),true);
  assert.deepEqual([(await read(long.id)).processed,(await read(short.id)).processed],[1,1],
    'the earlier long migration must not hold the queue until it finishes');
  for (let i=0; i<10 && ((await read(long.id)).state!=='completed' || (await read(short.id)).state!=='completed'); i++)
    assert.equal(await worker['transferBatch'](1),true);
  assert.deepEqual(await read(long.id),{state:'completed',processed:3});
  assert.deepEqual(await read(short.id),{state:'completed',processed:1});
  assert.equal(await worker['transferBatch'](1),false);
});

test('two projects migrate at the same time: replicas claim different projects instead of waiting for one another', async t => {
  const f = await issueFixture(t);
  const worker = f.app.get(ProjectManagementMigrationWorker);
  await worker.onModuleDestroy();
  const second = await f.project('DEPOT');
  const targets = [await f.project('SHIPNEW'), await f.project('DEPOTNEW')];
  await f.db.pool.query("UPDATE projects SET management='team' WHERE id=ANY($1::uuid[])",[[f.main.id,second.id]]);
  for (const project of [f.main,second]) for (const title of ['Принять паллеты с причала','Сверить пломбы контейнеров'])
    await response(await f.request(f.admin,`/projects/${project.id}/issues`,'POST',{title}),201);
  await f.db.pool.query(`CREATE FUNCTION slow_transfer() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(0.4); RETURN NEW; END $$;
    CREATE TRIGGER slow_transfer AFTER INSERT ON issue_ops_key_aliases FOR EACH ROW EXECUTE FUNCTION slow_transfer()`);
  const jobs = [];
  for (const [index,project] of [f.main,second].entries()) jobs.push(await response<{id:string}>(
    await f.request(f.admin,`/projects/${project.id}/management-migrations`,'POST',{targetProjectId:targets[index]!.id}),202));
  const replicas = [worker, new ProjectManagementMigrationWorker(f.db, f.app.get(AccessService), f.app.get(ProjectManagementBatch))];
  const started = performance.now();
  assert.deepEqual(await Promise.all(replicas.map(replica => replica['transferBatch'](1))),[true,true]);
  const elapsed = performance.now()-started;
  const {rows} = await f.db.pool.query<{processed:number}>(
    'SELECT processed FROM project_management_migrations WHERE id=ANY($1::uuid[]) ORDER BY processed',[jobs.map(job=>job.id)]);
  assert.deepEqual(rows.map(row=>row.processed),[1,1],'each replica advanced a different project');
  t.diagnostic('two overlapping batches took '+elapsed.toFixed(0)+' ms');
});
