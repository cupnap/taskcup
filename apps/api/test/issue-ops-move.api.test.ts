import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, IssueOptions, WorkflowScheme} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const path = (key: string) => '/issues/' + key;
const roles = (keys: IssueOptions) => ({
  standard: keys.types.find(type => type.isDefault)!,
  subtask: keys.types.find(type => type.subtask)!,
});
type Fixture = Awaited<ReturnType<typeof issueFixture>>;
async function templates(f: Fixture, projectId: string) {
  return response<IssueOptions>(await f.request(f.admin, `/projects/${projectId}/issue-options`), 200);
}

test('maps conversion to a valid target workflow status and updates fields in one transaction', async t => {
  const f = await issueFixture(t);
  const options = await templates(f, f.main.id);
  const {standard, subtask} = roles(options);
  const [todo, working, done] = options.statuses;
  const parent = await response<Issue>(await f.request(f.member, f.list, 'POST', {title:'Открытие нового склада'}), 201);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title:'Проверить холодильную установку'}), 201);
  const {rows:[state]} = await f.db.pool.query<{live: WorkflowScheme}>(
    'SELECT live FROM workflow_schemes WHERE project_id=$1', [f.main.id],
  );
  state!.live.workflows.push({
    id:randomUUID(), name:'Приёмка оборудования', typeIds:[subtask.id],
    initialStatusId: working!.id, statusIds:[working!.id,done!.id],
    transitions:[],
  });
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id,state!.live]);
  const compare = {typeId:subtask.id,parentId:parent.id,dueDate:'2028-05-12'};
  await rejected(await f.request(f.viewer,path(issue.key),'PATCH',{...compare,statusId:done!.id}),403,'FORBIDDEN');
  await rejected(await f.request(f.member,path(issue.key),'PATCH',{...compare,statusId:todo!.id}),409,'ISSUE_TRANSITION_UNAVAILABLE');
  assert.equal((await response<Issue>(await f.request(f.member,path(issue.key)),200)).typeId,standard.id);
  const converted = await response<Issue>(await f.request(f.member,path(issue.key),'PATCH',{
    ...compare,statusId:done!.id,description:'Согласовано с отделом эксплуатации',descriptionVersion:1,
  }),200);
  assert.equal(converted.id,issue.id);
  assert.equal(converted.parentId,parent.id);
  assert.equal(converted.statusId,done!.id);
  assert.equal(converted.dueDate,'2028-05-12');
  assert.equal(converted.description,'Согласовано с отделом эксплуатации');
  const restored = await response<Issue>(await f.request(f.member,path(issue.key),'PATCH',{
    typeId:standard.id,parentId:null,statusId:working!.id,
  }),200);
  assert.equal(restored.parentId,null);
  assert.equal(restored.statusId,working!.id);
  assert.equal(restored.resolvedAt,null);
});

test('moves a parent and its subtasks, preserves IDs and redirects keys only for destination readers', async t => {
  const f = await issueFixture(t);
  const destination = await f.project('DEPOT');
  const sourceOptions = await templates(f, f.main.id);
  const destinationOptions = await templates(f, destination.id);
  const parent = await response<Issue>(await f.request(f.member,f.list,'POST',{
    title:'Проверить отгрузку оборудования',description:'Заявка № 2028/705',assigneeId:f.member.id,
  }),201);
  const child = await response<Issue>(await f.request(f.member,f.list,'POST',{
    title:'Согласовать время прибытия',typeId:roles(sourceOptions).subtask.id,parentId:parent.id,
  }),201);
  const route = path(parent.key)+'/move';
  const body = {
    projectId:destination.id,typeId:roles(destinationOptions).standard.id,
    statusId:destinationOptions.statuses.find(status=>status.category==='in_progress')!.id,
    subtasks:{[child.id]:{statusId:destinationOptions.statuses.find(status=>status.category==='done')!.id}},
  };
  await rejected(await f.request(f.viewer,route,'POST',body),403,'FORBIDDEN');
  await rejected(await f.request(f.member,route,'POST',body),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,route,'POST',{...body,projectId:'?'}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,route,'POST',{...body,subtasks:{[child.id]:{statusId:randomUUID()}}}),404,'NOT_FOUND');
  assert.equal((await response<Issue>(await f.request(f.viewer,path(parent.key)),200)).key,parent.key);
  const moved = await response<Issue>(await f.request(f.admin,route,'POST',body),200);
  assert.equal(moved.id,parent.id);
  assert.equal(moved.statusId,body.statusId);
  assert.equal(moved.key,'DEPOT-1');
  assert.equal(moved.assigneeId,null);
  assert.equal(moved.description,'Заявка № 2028/705');
  const old = await response<Issue>(await f.request(f.admin,path(parent.key)),200);
  assert.equal(old.key,moved.key);
  const movedChild = await response<Issue>(await f.request(f.admin,path(child.key)),200);
  assert.equal(movedChild.id,child.id);
  assert.equal(movedChild.key,'DEPOT-2');
  assert.equal(movedChild.parentId,parent.id);
  assert.equal(movedChild.statusId,body.subtasks[child.id]!.statusId);
  const hidden = await response(await f.request(f.viewer,path(parent.key)),404);
  assert.deepEqual(hidden,await response(await f.request(f.viewer,'/issues/SHIP-99999'),404));
});

test('requires explicit security mapping and checks visibility both before and after move', async t => {
  const f = await issueFixture(t);
  const target = await f.project('DEPOT');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[target.id,f.viewer.id]);
  const options = await templates(f,target.id);
  const item = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Инвентаризация повреждённых грузов',
  }),201);
  const {rows:levels} = await f.db.pool.query<{id:string;project_id:string}>(
    `INSERT INTO permission_levels(project_id,name,principals)
     SELECT id,'Комиссия',ARRAY['role:admin'] FROM projects WHERE id=ANY($1::uuid[]) RETURNING id,project_id`,
    [[f.main.id,target.id]],
  );
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[item.id,levels.find(level=>level.project_id===f.main.id)!.id]);
  const route = path(item.key)+'/move';
  const body = {projectId:target.id,typeId:roles(options).standard.id};
  await rejected(await f.request(f.member,route,'POST',body),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,route,'POST',body),409,'ISSUE_MOVE_SECURITY_REQUIRED');
  const moved = await response<Issue>(await f.request(f.admin,route,'POST',{
    ...body,securityLevelId:levels.find(level=>level.project_id===target.id)!.id,
  }),200);
  await rejected(await f.request(f.viewer,path(moved.key)),404,'NOT_FOUND');
  await rejected(await f.request(f.viewer,path(item.key)),404,'NOT_FOUND');
});

test('records the old sprint status when the parent and subtask move and rejects a racing replay', async t => {
  const f = await issueFixture(t);
  const target = await f.project('DEPOT');
  const sourceOptions = await templates(f,f.main.id);
  const options = await templates(f,target.id);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Подготовить участок погрузки'}),201);
  const child = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Проверить температурный режим',typeId:roles(sourceOptions).subtask.id,parentId:issue.id,
  }),201);
  const {rows:[sprint]} = await f.db.pool.query<{id:string}>(
    `INSERT INTO board_sprints(project_id,board_id,name,start_date,end_date,status,started_at)
     SELECT project_id,id,'Приёмка 6','2028-01-14','2028-02-14','active',clock_timestamp() FROM boards WHERE project_id=$1 RETURNING id`,
    [f.main.id],
  );
  await f.db.pool.query('UPDATE issues SET board_sprint_id=$2 WHERE id=$1',[issue.id,sprint!.id]);
  const doneId = options.statuses.find(status=>status.category==='done')!.id;
  const move = () => f.request(f.admin,path(issue.key)+'/move','POST',{
    projectId:target.id,typeId:roles(options).standard.id,statusId:doneId,subtasks:{[child.id]:{statusId:doneId}},
  });
  const results = await Promise.all([move(),move()]);
  assert.deepEqual(results.map(result=>result.status).sort(),[200,409]);
  const {rows} = await f.db.pool.query(
    'SELECT issue_id,exit_outcome,done_at_exit FROM board_sprint_history WHERE sprint_id=$1 ORDER BY issue_id',
    [sprint!.id],
  );
  assert.deepEqual(rows, [issue.id,child.id].sort().map(issue_id=>({issue_id,exit_outcome:'moved_project',done_at_exit:false})));
});

test('requires newly applicable fields and replaces project-specific memberships atomically', async t => {
  const f = await issueFixture(t);
  const target = await f.project('DEPOT');
  const options = await templates(f,target.id);
  const {rows:components} = await f.db.pool.query<{id:string; project_id:string}>(
    `INSERT INTO project_components(project_id,name) VALUES($1,'Грузовой шлюз'),($2,'Входной контроль')
     RETURNING id,project_id`,[f.main.id,target.id],
  );
  const sourceComponent = components.find(({project_id})=>project_id===f.main.id)!.id;
  const destinationComponent = components.find(({project_id})=>project_id===target.id)!.id;
  const {rows:[field]} = await f.db.pool.query<{id:string}>(
    `INSERT INTO customfield_definitions(name,kind,owner_project_id,required)
     VALUES('Номер нового пропуска','text',$1,true) RETURNING id`,[target.id],
  );
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Переместить экземпляр на другой участок',extensions:{components:[sourceComponent]},
  }),201);
  const move = path(issue.key)+'/move';
  const body = {projectId:target.id,typeId:roles(options).standard.id};
  await rejected(await f.request(f.admin,move,'POST',body),422,'CUSTOMFIELD_REQUIRED');
  const stayed = await response<Issue>(await f.request(f.admin,path(issue.key)),200);
  assert.equal(stayed.projectId,f.main.id);
  assert.deepEqual(stayed.extensions?.components,[{id:sourceComponent,name:'Грузовой шлюз',archived:false}]);

  const moved = await response<Issue>(await f.request(f.admin,move,'POST',{
    ...body,extensions:{components:[destinationComponent],customFields:{[field!.id]:'ЭКМ-1623/2028'}},
  }),200);
  assert.deepEqual(moved.extensions?.components,[{id:destinationComponent,name:'Входной контроль',archived:false}]);
  assert.deepEqual(moved.extensions?.customFields,{[field!.id]:'ЭКМ-1623/2028'});
});

test('retains old-key VCS links and hides repository activity from destination-only readers', async t => {
  const f = await issueFixture(t);
  const target = await f.project('DEPOT');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[target.id,f.outsider.id]);
  const options = await templates(f,target.id);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Развернуть очередь накладных'}),201);
  const {rows:[repo]} = await f.db.pool.query<{id:string}>(
    `WITH connection AS (
      INSERT INTO vcs_connections(name,provider,base_url)
      VALUES('Внутренний репозиторий','gitlab','https://gitlab.example.test') RETURNING id
    )
    INSERT INTO vcs_repositories(connection_id,external_id,name,path,url)
    SELECT id,'9921','Отгрузки','delivery/loads','https://gitlab.example.test/delivery/loads' FROM connection RETURNING id`,
  );
  await f.db.pool.query('INSERT INTO vcs_repository_projects VALUES($1,$2)',[repo!.id,f.main.id]);
  const addItem = (value:string) => f.db.pool.query(
    `INSERT INTO vcs_items(repository_id,kind,external_id,title,url,observed_at,issue_keys)
     VALUES($1,'commit',$2,'Исправить обработку накладной','https://gitlab.example.test/delivery/loads',now(),ARRAY[$3::text])`,
    [repo!.id,value,issue.key],
  );
  const {linkItems} = await import('../src/modules/vcs/items');
  await addItem('b22f13a2b1a7');
  await f.db.transaction(({client})=>linkItems(client,repo!.id));
  const moved = await response<Issue>(await f.request(f.admin,path(issue.key)+'/move','POST',{
    projectId:target.id,typeId:roles(options).standard.id,
  }),200);
  await addItem('0d131420b806');
  await f.db.transaction(({client})=>linkItems(client,repo!.id));
  const panel = path(moved.key)+'/development';
  type Development = {commits:{total:number}};
  assert.equal((await response<Development>(await f.request(f.admin,panel),200)).commits.total,2);
  assert.equal((await response<Development>(await f.request(f.outsider,panel),200)).commits.total,0);
  const matches = '/query/search?' + new URLSearchParams({q:`key = ${moved.key} AND development[commits].all > 0`});
  assert.equal((await response<{items:Issue[]}>(await f.request(f.admin,matches),200)).items.length,1);
  assert.equal((await response<{items:Issue[]}>(await f.request(f.outsider,matches),200)).items.length,0);
  const history = await response<{items:{field:string;before:unknown}[]}>(
    await f.request(f.outsider,path(moved.key)+'/history'),200,
  );
  assert.deepEqual(history.items.find(({field})=>field==='projectId')?.before,{deleted:true});
});
