import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { unprotectedRoutes } from '../src/core';
import { issueFixture, rejected, response, type IssueTestUser } from './issues-fixture';

const route = (projectId:string) => '/projects/'+projectId+'/site-export';
type Job = {id:string; state:string; processed:number; total:number; errorCode:string|null};
type Archive = {format:string; version:number; mode:string; workflow:{statuses:{id:string;name:string}[]};
  issues:{number:number;title:string;description:string;dueDate:string|null}[]};
type Preview = {mode:string; issueCount:number; revision:string; conflicts:{code:string;reference:string|null}[]};

async function untilSettled(get:()=>Promise<Job>) {
  const end = Date.now()+10000;
  for (;;) {
    const job = await get();
    if (job.state==='completed' || job.state==='failed' || Date.now()>=end) return job;
    await delay(80);
  }
}

test('project export and restore preserve visible issues and remap workflow statuses without exposing restricted rows', async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.admin,'/profile','PATCH',{language:'en'}),200);
  const source = route(f.main.id);
  const destination = await f.project('RESTORE');
  const target = route(destination.id);
  const archivePath = source+'/archive?mode=project&stream=false';
  assert.deepEqual(unprotectedRoutes(f.app).filter(name=>name.startsWith('ProjectTransferController.')),[]);
  await response(await f.request(f.viewer,archivePath),403);
  const hiddenProject = await response(await f.request(f.outsider,archivePath),404);
  assert.deepEqual(await response(await f.request(f.outsider,route(randomUUID())+'/archive?mode=project'),404),hiddenProject);
  await response(await f.request(f.admin,route('мусор')+'/archive?mode=project'),400);
  const {statuses} = await response<{statuses:{id:string;category:string}[]}>(await f.request(f.admin,f.options),200);
  const done = statuses.find(status=>status.category==='done')!;
  const issue = await response<{id:string}>(await f.request(f.admin,f.list,'POST',{
    title:'Установить датчики на складе № 3',description:'Кабель проложен.\nДлина 18 метров.',labels:['склад','монтаж'],dueDate:'2026-12-12',
  }),201);
  await f.db.pool.query('UPDATE issues SET status_id=$2 WHERE id=$1',[issue.id,done.id]);
  const restricted = await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Скрытый контракт поставщика'}),201);
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Исключительно для внутреннего аудита',principals:['role:viewer'],
  }),201);
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[restricted.id,level.id]);
  const exported = await f.request(f.admin,archivePath);
  assert.match(exported.headers.get('content-disposition') ?? '',/^attachment;/);
  const archive = await response<Archive>(exported,200);
  assert.equal(archive.format,'taskcup-project');
  assert.deepEqual(archive.issues.map(({number,title,description,dueDate})=>({number,title,description,dueDate})),[
    {number:1,title:'Установить датчики на складе № 3',description:'Кабель проложен.\nДлина 18 метров.',dueDate:'2026-12-12'},
  ]);
  assert.ok(!JSON.stringify(archive).includes(restricted.id));
  const bearer = async (scopes:string[]) => response<{secret:string}>(
    await f.request(f.admin,'/profile/tokens','POST',{name:'Перенос склада',scopes}),201,
  );
  const privileged = await bearer(['project:admin']);
  assert.deepEqual(await response(await fetch(f.base+archivePath,{headers:{authorization:'Bearer '+privileged.secret}}),200),archive);
  const read = await bearer(['read']);
  await response(await fetch(f.base+archivePath,{headers:{authorization:'Bearer '+read.secret}}),403);
  const {revision} = await response<{revision:string}>(await f.request(f.admin,target+'/configuration-state'),200);
  const input = {archive,revision};
  await response(await f.request(f.viewer,target+'/preview','POST',input),404);
  await response(await f.request(f.admin,target+'/preview','POST',{...input,archive:{...archive,version:9}}),400);
  assert.deepEqual((await response<Preview>(await f.request(f.admin,target+'/preview','POST',input),200)).conflicts,[]);
  const queued = await response<Job & {source:{key:string;name:string}}>(await f.request(f.admin,target+'/import','POST',input),202);
  assert.equal(queued.source.key,'SHIP');
  const status = (as:IssueTestUser, id=queued.id) => f.request(as,target+'/imports/'+id);
  assert.deepEqual(await response(await status(f.admin,randomUUID()),404),{error:{code:'NOT_FOUND',message:'Resource not found'}});
  await response(await status(f.admin,'не-идентификатор'),400);
  const complete = await untilSettled(async()=>response<Job>(await status(f.admin),200));
  assert.deepEqual([complete.state,complete.processed,complete.total,complete.errorCode],['completed',1,1,null]);
  const imported = await response<{title:string;status:{category:string};labels:string[];dueDate:string}>(
    await f.request(f.admin,'/issues/'+destination.key+'-1'),200,
  );
  assert.equal(imported.title,archive.issues[0]!.title);
  assert.deepEqual([imported.status.category,imported.labels,imported.dueDate],['done',['склад','монтаж'],'2026-12-12']);
  const found = await response<{items:{key:string}[]}>(await f.request(f.admin,
    '/query/search?'+new URLSearchParams({q:'project = '+destination.key})),200);
  assert.deepEqual(found.items.map(item=>item.key),[destination.key+'-1']);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[destination.id,f.viewer.id]);
  const historyPath = '/issues/'+destination.key+'-1/history';
  type IssueHistory = {items:{field:string;after:unknown;display?:{labelKey:string}}[]};
  for (const actor of [f.admin,f.viewer]) {
    const restoredHistory = await response<IssueHistory>(await f.request(actor,historyPath),200);
    const marker = restoredHistory.items.find(item=>item.field==='siteProjectImport');
    assert.equal(marker?.after,true);
    assert.equal(marker?.display?.labelKey,'site-export.project.imported');
    assert.ok(!JSON.stringify(restoredHistory).includes('SHIP-1'));
  }
  assert.equal((await response<Job>(await f.request(f.admin,target+'/import','POST',input),202)).id,queued.id);
  const events = await f.db.pool.query(`SELECT type,payload FROM outbox_events
    WHERE type IN ('site-export.project.imported','workflow.published') AND payload->>'projectId'=$1`,[destination.id]);
  assert.deepEqual(events.rows,[{type:'site-export.project.imported',payload:{
    projectId:destination.id,jobId:queued.id,mode:'project',version:3,
  }}]);
  const {rows:audits} = await f.db.pool.query(`SELECT via,project_id,object_id FROM audit_entries
    WHERE action='site-export.project.view' ORDER BY at`);
  assert.deepEqual(audits,[
    {via:'session',project_id:f.main.id,object_id:f.main.id},{via:'token',project_id:f.main.id,object_id:f.main.id},
  ]);
});

test('project import does not expose hidden occupancy and stops when a queued session is revoked', async t => {
  const f = await issueFixture(t);
  const archive = await response<Archive>(await f.request(f.admin,route(f.main.id)+'/archive?mode=configuration'),200);
  const destination = await f.project('DEST',f.member);
  const target = route(destination.id);
  const {revision} = await response<{revision:string}>(await f.request(f.member,target+'/configuration-state'),200);
  const input = {archive,revision};
  const level = await response<{id:string}>(await f.request(f.member,'/projects/'+destination.id+'/permission-levels','POST',{
    name:'Внутренний контур',principals:['role:viewer'],
  }),201);
  const empty = await response(await f.request(f.member,target+'/preview','POST',input),403);
  const hidden = await response<{id:string}>(await f.request(f.member,'/projects/'+destination.id+'/issues','POST',{title:'Не показывать даже наличие'}),201);
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[hidden.id,level.id]);
  assert.deepEqual(await response(await f.request(f.member,target+'/preview','POST',input),403),empty);

  const other = await f.project('SAFE',f.member);
  const safe = route(other.id);
  const next = await response<{revision:string}>(await f.request(f.member,safe+'/configuration-state'),200);
  const lock = await f.db.pool.connect();
  let queued:Job;
  try {
    await lock.query("SELECT pg_advisory_lock(hashtext('site-export.project-imports'))");
    queued = await response<Job>(await f.request(f.member,safe+'/import','POST',{archive,revision:next.revision}),202);
    assert.equal(queued.state,'queued');
    await response(await f.request(f.member,'/auth/logout','POST'),204);
  } finally {
    await lock.query("SELECT pg_advisory_unlock(hashtext('site-export.project-imports'))");
    lock.release();
  }
  const complete = await untilSettled(async()=>{
    const {rows:[job]} = await f.db.pool.query<Job>(
      'SELECT id,state,processed,total,error_code AS "errorCode" FROM site_export_project_imports WHERE id=$1',[queued.id],
    );
    return job!;
  });
  assert.deepEqual([complete.state,complete.processed,complete.errorCode],['failed',0,'SITE_PROJECT_IMPORT_AUTH']);
  assert.equal((await f.db.pool.query('SELECT version FROM workflow_schemes WHERE project_id=$1',[other.id])).rows[0].version,1);
});

test('single and bulk issue creation check project access before refusing an active import', async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  const target = route(f.main.id);
  const source = await f.project('DEPOT');
  await response(await f.request(f.admin,'/projects/'+source.id+'/issues','POST',{title:'Сверить журнал приёмки'}),201);
  const archive = await response<Archive>(await f.request(f.admin,route(source.id)+'/archive?mode=project&stream=false'),200);
  const {revision} = await response<{revision:string}>(await f.request(f.admin,target+'/configuration-state'),200);
  const lock = await pool.connect();
  try {
    await lock.query("SELECT pg_advisory_lock(hashtext('site-export.project-imports'))");
    const queued = await response<Job>(await f.request(f.admin,target+'/import','POST',{archive,revision}),202);
    await lock.query(`INSERT INTO site_export_project_import_workspace(project_id,job_id,saved_workflow,saved_counter)
      SELECT s.project_id,$2,s.live,c.last_number FROM workflow_schemes s JOIN issue_counters c USING(project_id)
      WHERE s.project_id=$1`,[f.main.id,queued.id]);
    const routes = [
      ['/issues',{title:'Сверить накладную'}],
      ['/issue-ops/bulk-create',{titles:['Проверить пломбы','Подтвердить отгрузку']}],
    ] as const;
    for (const [path,body] of routes) {
      const create = (user:IssueTestUser, project=f.main.id) => f.request(user,'/projects/'+project+path,'POST',body);
      await rejected(await create(f.member),409,'SITE_PROJECT_IMPORT_CONFLICT');
      await response(await create(f.viewer),403);
      assert.deepEqual(await response(await create(f.outsider),404),await response(await create(f.outsider,randomUUID()),404));
    }
    await lock.query('DELETE FROM site_export_project_import_workspace WHERE job_id=$1',[queued.id]);
    await lock.query('DELETE FROM site_export_project_imports WHERE id=$1',[queued.id]);
    for (const [path,body] of routes) await response(await f.request(f.member,'/projects/'+f.main.id+path,'POST',body),201);
  } finally {
    try { await lock.query("SELECT pg_advisory_unlock(hashtext('site-export.project-imports'))"); }
    finally { lock.release(); }
  }
});

test('configuration transport copies a live workflow, preflights stale edits and rejects an occupied target', async t => {
  const f = await issueFixture(t);
  const flow = '/projects/'+f.main.id+'/workflow';
  const current = await response<{version:number;live:{statuses:{id:string;name:string}[]}}>(await f.request(f.admin,flow),200);
  current.live.statuses[0]!.name = 'Готово к испытаниям';
  const draft = await response<{version:number}>(await f.request(f.admin,flow+'/draft','PUT',{version:current.version,scheme:current.live}),200);
  await response(await f.request(f.admin,flow+'/publish','POST',{version:draft.version}),200);
  const archive = await response<Archive>(await f.request(f.admin,route(f.main.id)+'/archive?mode=configuration'),200);
  assert.equal(archive.mode,'configuration');
  assert.deepEqual(archive.issues,[]);
  assert.equal(archive.workflow.statuses[0]!.name,'Готово к испытаниям');
  const destination = await f.project('COPYCFG');
  const target = route(destination.id);
  const {revision} = await response<{revision:string}>(await f.request(f.admin,target+'/configuration-state'),200);
  const input = {archive,revision};
  const existing = await response<{revision:string}>(await f.request(f.admin,route(f.main.id)+'/configuration-state'),200);
  await response(await f.request(f.admin,f.list,'POST',{title:'Продолжить работу в исходном проекте'}),201);
  const occupied = await response<Preview>(await f.request(f.admin,route(f.main.id)+'/preview','POST',{archive,revision:existing.revision}),200);
  assert.ok(occupied.conflicts.some(conflict=>conflict.code==='TARGET_NOT_EMPTY'));
  const saved = await response<Job>(await f.request(f.admin,target+'/import','POST',input),202);
  assert.equal((await untilSettled(async()=>response<Job>(await f.request(f.admin,target+'/imports/'+saved.id),200))).state,'completed');
  const installed = await response<{live:{statuses:{id:string;name:string}[]}}>(await f.request(f.admin,'/projects/'+destination.id+'/workflow'),200);
  assert.equal(installed.live.statuses[0]!.name,archive.workflow.statuses[0]!.name);
  assert.notEqual(installed.live.statuses[0]!.id,archive.workflow.statuses[0]!.id);
  const edited = {...archive,workflow:{...archive.workflow,statuses:archive.workflow.statuses.map((status,i)=>i===0 ? {...status,name:'Новая версия'} : status)}};
  await response(await f.request(f.admin,target+'/import','POST',{archive:edited,revision}),409);
  const {rows} = await f.db.pool.query('SELECT project_id,object_id FROM audit_entries WHERE action=$1 AND object_id=$2',
    ['site-export.project.manage',saved.id]);
  assert.deepEqual(rows,[{project_id:destination.id,object_id:saved.id}]);
});

test('queued imports alternate batches between projects and share one quota per project', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query(`
    INSERT INTO issues(project_id,number,title,description,author_id,type_id,status_id,priority_id)
    SELECT $1,n,'Осмотреть секцию '||n,'Проверить датчики и расписание разгрузки.',$2,t.id,s.id,p.id
    FROM generate_series(1,25) n
    JOIN issue_types t ON t.project_id=$1 AND t.is_default
    JOIN issue_statuses s ON s.project_id=$1 AND s.is_default
    JOIN project_issue_priorities p ON p.project_id=$1 AND p.is_default`,[f.main.id,f.admin.id]);
  const archive = await response<Archive>(await f.request(f.admin,route(f.main.id)+'/archive?mode=project&stream=false'),200);
  assert.equal(archive.issues.length,25);
  await f.db.pool.query(`
    CREATE TABLE test_import_progress(position bigint GENERATED ALWAYS AS IDENTITY, job_id uuid, processed int);
    CREATE FUNCTION test_import_progress() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO test_import_progress(job_id,processed) VALUES(NEW.id,NEW.processed);
      RETURN NEW;
    END $$;
    CREATE TRIGGER test_import_progress AFTER UPDATE OF processed ON site_export_project_imports FOR EACH ROW
      WHEN (OLD.processed IS DISTINCT FROM NEW.processed) EXECUTE FUNCTION test_import_progress()`);
  const first = route((await f.project('EAST')).id);
  const second = route((await f.project('WEST')).id);
  const state = async (path:string) => response<{revision:string}>(await f.request(f.admin,path+'/configuration-state'),200);
  await f.db.pool.query("ALTER TABLE site_export_project_imports ALTER COLUMN ready_at SET DEFAULT 'infinity'");
  const jobs:{path:string;job:Job}[] = [];
  for (const path of [first,second]) {
    const {revision} = await state(path);
    const job = await response<Job>(await f.request(f.admin,path+'/import','POST',{archive,revision}),202);
    jobs.push({path,job});
  }
  const {revision} = await state(first);
  const repeated = {archive:{...archive,source:{key:'SHIP',name:'Повторный архив'}},revision};
  await response(await f.request(f.admin,first+'/import','POST',repeated),409);
  await f.db.pool.query(`INSERT INTO site_export_project_import_workspace
    (project_id,job_id,saved_workflow,saved_counter,saved_catalogue)
    SELECT j.project_id,j.id,w.live,c.last_number,'{}'::jsonb
    FROM site_export_project_imports j JOIN workflow_schemes w USING(project_id)
    JOIN issue_counters c USING(project_id) WHERE j.id=$1`,[jobs[0]!.job.id]);
  await response(await f.request(f.admin,first+'/import','POST',repeated),409);
  await f.db.pool.query('DELETE FROM site_export_project_import_workspace WHERE job_id=$1',[jobs[0]!.job.id]);
  await f.db.pool.query('UPDATE site_export_project_imports SET ready_at=clock_timestamp() WHERE id=ANY($1::uuid[])',
    [jobs.map(({job})=>job.id)]);
  for (const {path,job} of jobs) {
    const settled = await untilSettled(async()=>response<Job>(await f.request(f.admin,path+'/imports/'+job.id),200));
    assert.equal(settled.state,'completed');
  }
  const {rows} = await f.db.pool.query<{job_id:string;processed:number}>('SELECT job_id,processed FROM test_import_progress ORDER BY position');
  // Both projects become ready together. Either may take the first turn.
  const firstRound = rows.slice(0, 2).map(row => row.job_id);
  assert.deepEqual([...firstRound].sort(), jobs.map(({job}) => job.id).sort());
  assert.deepEqual(rows, [
    ...firstRound.map(job_id => ({job_id, processed:20})),
    ...firstRound.map(job_id => ({job_id, processed:25})),
  ]);
});

test('export includes a visible secured parent, preserves its subtask and imports both', async t=>{
  const f = await issueFixture(t);
  const {rows:[subtask]} = await f.db.pool.query<{id:string}>(
    'SELECT id FROM issue_types WHERE project_id=$1 AND subtask',[f.main.id]);
  const parent = await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Аудит поставки'}),201);
  await response(await f.request(f.admin,f.list,'POST',{title:'Проверить акт',typeId:subtask!.id,parentId:parent.id}),201);
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Аудит команды поставок',principals:['role:admin'],
  }),201);
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1 OR parent_id=$1',[parent.id,level.id]);
  await response(await f.request(f.admin,'/issues/'+parent.key),200);
  const archive = await response<Omit<Archive,'issues'> & {issues:{number:number;parentNumber:number|null;securityLevelId:string}[]}>(
    await f.request(f.admin,route(f.main.id)+'/archive?mode=project&stream=false'),200);
  assert.deepEqual(archive.issues.map(({number,parentNumber,securityLevelId})=>[number,parentNumber,securityLevelId]),
    [[1,null,level.id],[2,1,level.id]]);
  const copy = await f.project('SECOPY');
  const path = route(copy.id);
  const {revision} = await response<{revision:string}>(await f.request(f.admin,path+'/configuration-state'),200);
  const input = {archive,revision};
  assert.deepEqual((await response<Preview>(await f.request(f.admin,path+'/preview','POST',input),200)).conflicts,[]);
  const job = await response<Job>(await f.request(f.admin,path+'/import','POST',input),202);
  assert.equal((await untilSettled(async()=>response<Job>(await f.request(f.admin,path+'/imports/'+job.id),200))).state,'completed');
  const {rows:[restored]} = await f.db.pool.query(`
    SELECT parent.number AS parent,child.number AS child,parent.security_level_id IS NOT NULL AS protected
    FROM issues child JOIN issues parent ON parent.id=child.parent_id WHERE child.project_id=$1`,[copy.id]);
  assert.deepEqual(restored,{parent:1,child:2,protected:true});
});

test('revocation after the first completed import batch leaves the project untouched and permits retry', async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query(`
    INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id)
    SELECT $1,n,'Место хранения № '||n,t.id,s.id,p.id,$2
    FROM generate_series(1,41) n JOIN issue_types t ON t.project_id=$1 AND t.is_default
    JOIN issue_statuses s ON s.project_id=$1 AND s.is_default
    JOIN project_issue_priorities p ON p.project_id=$1 AND p.is_default`,[f.main.id,f.admin.id]);
  const archive = await response<Archive>(await f.request(f.admin,route(f.main.id)+'/archive?mode=project&stream=false'),200);
  const operator = await f.user('Оператор склада');
  const target = await f.project('RETRY',operator);
  const path = route(target.id);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[target.id,f.admin.id]);
  await f.db.pool.query(`
    CREATE FUNCTION test_revoke_when_import_advances() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      DELETE FROM sessions WHERE user_id=NEW.actor_id;
      RETURN NEW;
    END $$;
    CREATE TRIGGER test_revoke_when_import_advances AFTER UPDATE OF processed ON site_export_project_imports
    FOR EACH ROW WHEN (OLD.processed=0 AND NEW.processed=20) EXECUTE FUNCTION test_revoke_when_import_advances()`);
  const input = {archive,...await response<{revision:string}>(await f.request(operator,path+'/configuration-state'),200)};
  const job = await response<Job>(await f.request(operator,path+'/import','POST',input),202);
  const interrupted = await untilSettled(async()=>{
    const {rows:[current]} = await f.db.pool.query<Job>(
      'SELECT id,state,processed,total,error_code AS "errorCode" FROM site_export_project_imports WHERE id=$1',[job.id]);
    return current!;
  });
  assert.deepEqual([interrupted.state,interrupted.processed,interrupted.errorCode],['failed',20,'SITE_PROJECT_IMPORT_AUTH']);
  const {rows:[after]} = await f.db.pool.query(`
    SELECT (SELECT count(*)::int FROM issues WHERE project_id=$1) AS issues,version
    FROM workflow_schemes WHERE project_id=$1`,[target.id]);
  assert.deepEqual(after,{issues:0,version:1});
  await f.db.pool.query('DROP TRIGGER test_revoke_when_import_advances ON site_export_project_imports');
  const preview = await response<Preview>(await f.request(f.admin,path+'/preview','POST',input),200);
  assert.deepEqual(preview.conflicts,[]);
  const retry = await response<Job>(await f.request(f.admin,path+'/import','POST',input),202);
  const result = await untilSettled(async()=>response<Job>(await f.request(f.admin,path+'/imports/'+retry.id),200));
  assert.deepEqual([result.state,result.processed,result.errorCode],['completed',41,null]);
});
