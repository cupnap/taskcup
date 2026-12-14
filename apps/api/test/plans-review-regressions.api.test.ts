import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Board, Issue, IssueOptions, Page, Plan, PlanDependency, PlanDraftCreateResult, PlanDraftReview, PlanScenario,
  PlanCapacity, PlanScheduleResult, PlanWorkItem, PlanWorkSummary} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import {issueFixture, rejected, response} from './issues-fixture';

test('Plans list and summary use the same visible cross-project sprint dates', async t => {
  const f = await issueFixture(t);
  const dock = await f.project('DOCK');
  const board = await response<Board>(await f.request(f.admin,'/projects/' + dock.id + '/boards','POST',{name:'Общий спринт',kind:'scrum'}),201);
  const {rows:[sprint]} = await f.db.pool.query<{id:string}>(
    `INSERT INTO board_sprints(project_id,board_id,name,status,start_date,end_date)
     VALUES ($1,$2,'Общий спринт 1','planned',date '2020-03-01',date '2020-03-14') RETURNING id`,[dock.id,board.id]);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Погрузить паром'}),201);
  await f.db.pool.query('UPDATE issues SET board_sprint_id=$2 WHERE id=$1',[issue.id,sprint!.id]);
  const conflict = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Согласовать график',extensions:{targetDates:{start:'2020-02-29'}},
  }),201);
  await f.db.pool.query('UPDATE issues SET board_sprint_id=$2 WHERE id=$1',[conflict.id,sprint!.id]);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Паром',sources:[{kind:'project',id:f.main.id}],access:'authenticated',
  }),201);
  const path = '/plans/' + plan.id;
  for (const [user,readable] of [[f.admin,true],[f.viewer,false]] as const) {
    const {items} = await response<Page<PlanWorkItem>>(await f.request(user,path + '/items'),200);
    const item = items.find(({id}) => id === issue.id)!;
    assert.deepEqual([item.start,item.end,item.sprintId],readable ? ['2020-03-01','2020-03-14',sprint!.id] : [null,null,null]);
    const {scheduled,overdue,sprintDateConflicts} = await response<PlanWorkSummary>(await f.request(user,path + '/summary'),200);
    assert.deepEqual([scheduled,overdue,sprintDateConflicts],readable ? [2,2,1] : [0,0,0]);
    assert.equal(items.find(({id}) => id === conflict.id)?.warnings.includes('sprintDates'),readable);
  }
  const {items} = await response<Page<PlanWorkItem>>(await f.request(f.admin,path + '/items'),200);
  const revision = items.find(({id}) => id === conflict.id)!.revision;
  await response(await f.request(f.admin,path + '/scenarios/' + plan.defaultScenarioId + '/drafts','POST',{
    version:1,edits:[{issueId:conflict.id,revision,patch:{sprintId:null}}],
  }),201);
  const preview = await response<Page<PlanWorkItem>>(await f.request(f.admin,path + '/items'),200);
  const cleared = preview.items.find(({id}) => id === conflict.id)!;
  assert.deepEqual([cleared.sprintId,cleared.start,cleared.end],[null,'2020-02-29',null]);
  assert.equal(cleared.warnings.includes('sprintDates'),false);
  const {scheduled,overdue,sprintDateConflicts} = await response<PlanWorkSummary>(await f.request(f.admin,path + '/summary'),200);
  assert.deepEqual([scheduled,overdue,sprintDateConflicts],[1,1,0]);
});

test('Plans masks a draft-created parent and its reference for a viewer', async t => {
  const f = await issueFixture(t);
  const {types} = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Проверить кран'}),201);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Краны',sources:[{kind:'project',id:f.main.id}],access:'authenticated',
  }),201);
  const path = '/plans/' + plan.id;
  const drafts = path + '/scenarios/' + plan.defaultScenarioId + '/drafts';
  const epic = await response<PlanDraftCreateResult>(await f.request(f.admin,drafts + '/create','POST',{
    version:1,projectId:f.main.id,issue:{title:'Эпик кранов',typeId:types.find(type => type.epic)!.id},
  }),201);
  const {items} = await response<Page<PlanWorkItem>>(await f.request(f.admin,path + '/items'),200);
  const revision = items.find(item => item.id === issue.id)!.revision;
  await response<PlanScenario>(await f.request(f.admin,drafts,'POST',{
    version:epic.version,edits:[{issueId:issue.id,revision,patch:{parentId:epic.id}}],
  }),201);
  const preview = await response<Page<PlanWorkItem>>(await f.request(f.admin,path + '/items'),200);
  assert.equal(preview.items.find(({id}) => id === issue.id)?.parentId,epic.id);
  for (const [user,visible] of [[f.viewer,1],[f.outsider,0]] as const) {
    const page = await response<Page<PlanWorkItem>>(await f.request(user,path + '/items'),200);
    assert.deepEqual(page.items.map(({id,parentId}) => [id,parentId]),visible ? [[issue.id,null]] : []);
    const summary = await response<PlanWorkSummary>(await f.request(user,path + '/summary'),200);
    assert.equal(summary.total,visible);
    const review = await response<PlanDraftReview>(await f.request(user,drafts),200);
    assert.deepEqual(review.items.map(({issueId,patch,canEdit}) => [issueId,patch,canEdit]),visible ? [[issue.id,{},false]] : []);
  }
});

test('Plans auto-scheduling preserves a start or finish pinned to a non-working day', async t => {
  const f = await issueFixture(t);
  const board = await response<Board>(await f.request(f.admin,'/projects/' + f.main.id + '/boards','POST',{name:'Будни',kind:'scrum'}),201);
  await f.db.pool.query('UPDATE boards SET presentation=$2 WHERE id=$1',[board.id,{
    calendar:{timeZone:'Europe/Athens',weekdays:[1,2,3,4,5],holidays:[]},
  }]);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{name:'Будни',sources:[{kind:'board',id:board.id}]}),201);
  const path = '/plans/' + plan.id;
  const team = {id:randomUUID(),name:'Бригада',teamId:null,boardId:board.id,unit:'points',capacity:10,members:1,iterationDays:7};
  const weekend = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Начать в субботу',extensions:{storyPoints:3,targetDates:{start:'2029-05-05'}},
  }),201);
  const weekendEnd = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Закончить в воскресенье',extensions:{storyPoints:2,targetDates:{end:'2029-05-06'}},
  }),201);
  await response(await f.request(f.admin,path + '/planning','PUT',{
    version:1,teams:[{...team,issueIds:[weekend.id,weekendEnd.id]}],iterations:[],allocations:[],releases:[],
  }),200);
  const schedule = await response<PlanScheduleResult>(await f.request(f.admin,path + '/auto-schedule','POST',{start:'2029-04-30'}),200);
  assert.deepEqual(schedule.unscheduled.map(({reason}) => reason),[],'a weekend-pinned date must not make the item unschedulable');
  const changes = new Map(schedule.changes.map(({issueId,patch}) => [issueId,patch]));
  assert.deepEqual(changes.get(weekend.id),{start:'2029-05-05',end:'2029-05-11'});
  assert.deepEqual(changes.get(weekendEnd.id),{start:'2029-04-30',end:'2029-05-06'});
  const constrained = await response<PlanScheduleResult>(await f.request(f.admin,path + '/auto-schedule','POST',{
    start:'2029-05-05',issueIds:[weekendEnd.id],
  }),200);
  assert.deepEqual(constrained.unscheduled,[{issueId:weekendEnd.id,key:weekendEnd.key,reason:'dueDate'}]);
});

test('Plans capacity keeps weekend-dated work and auto-scheduling blames the dependency before a weekend deadline', async t => {
  const f = await issueFixture(t);
  const weekend = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Выходные работы на причале',extensions:{storyPoints:5,targetDates:{start:'2029-05-05',end:'2029-05-06'}},
  }),201);
  const first = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Предшественник до пятницы',extensions:{storyPoints:1,targetDates:{start:'2029-04-30',end:'2029-05-04'}},
  }),201);
  const second = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Срок в субботу',extensions:{storyPoints:1,targetDates:{end:'2029-05-05'}},
  }),201);
  await f.db.pool.query("INSERT INTO issue_links(source_id,target_id,kind) VALUES ($1,$2,'blocks')",[first.id,second.id]);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{name:'Выходные',sources:[{kind:'project',id:f.main.id}]}),201);
  const path = '/plans/' + plan.id;
  const team = {id:randomUUID(),name:'Бригада',teamId:null,boardId:null,unit:'points',capacity:10,members:1,iterationDays:7,
    issueIds:[weekend.id,first.id,second.id]};
  const iteration = {id:randomUUID(),teamId:team.id,sprintId:null,name:'Май',start:'2029-04-30',end:'2029-05-13',capacity:null};
  await response(await f.request(f.admin,path + '/planning','PUT',{version:1,teams:[team],iterations:[iteration],allocations:[],releases:[]}),200);
  const capacity = await response<PlanCapacity>(await f.request(f.admin,path + '/capacity'),200);
  assert.equal(capacity.iterations[0]!.planned,6);
  const result = await response<PlanScheduleResult>(await f.request(f.admin,path + '/auto-schedule','POST',{start:'2029-04-30',issueIds:[second.id]}),200);
  assert.deepEqual(result.unscheduled,[{issueId:second.id,key:second.key,reason:'dependencyDates'}]);
});

test('Plans draft and planning routes validate malformed input and handle the last representable day', async t => {
  const f = await issueFixture(t);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{name:'Мусор',sources:[{kind:'project',id:f.main.id}]}),201);
  const path = '/plans/' + plan.id;
  const drafts = path + '/scenarios/' + plan.defaultScenarioId + '/drafts';
  const cases: [string,string,unknown?][] = [
    ['GET',drafts + '?limit=abc'],
    ['GET',drafts + '?cursor=%00'],
    ['POST',drafts,{version:1,edits:[{issueId:'x',revision:'r',patch:null}]}],
    ['POST',drafts,{version:1,edits:[{issueId:randomUUID(),revision:'r',patch:null}]}],
    ['POST',drafts,{version:'1',edits:[]}],
    ['POST',drafts + '/commit',{version:1,issueIds:[randomUUID()]}],
    ['POST',drafts + '/commit',{version:1,issueIds:['../']}],
    ['POST',path + '/auto-schedule',{start:'2029-02-30'}],
    ['POST',path + '/auto-schedule',{start:'0000-01-01'}],
    ['GET',path + '/capacity?scenarioId=zzz'],
    ['POST',path + '/scenarios',{name:'Копия',copyFrom:randomUUID()}],
    ['POST',path + '/scenarios',{name:'Копия',copyFrom:'nope'}],
  ];
  for (const [method,url,body] of cases) {
    const res = await f.request(f.admin,url,method,body);
    assert.ok(res.status >= 400 && res.status < 500,method + ' ' + url + ': ' + res.status + ' ' + await res.text());
  }
  const boundary = await response<PlanScheduleResult>(await f.request(f.admin,path + '/auto-schedule','POST',{start:'9999-12-31'}),200);
  assert.deepEqual(boundary.changes,[]);
});

test('Plans preserves a shared draft when its author is deleted and another editor saves it', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Опломбировать'}),201);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Авторы',sources:[{kind:'project',id:f.main.id}],shares:[{kind:'user',id:f.member.id,role:'editor'}],
  }),201);
  const path = '/plans/' + plan.id;
  const drafts = path + '/scenarios/' + plan.defaultScenarioId + '/drafts';
  const {items} = await response<Page<PlanWorkItem>>(await f.request(f.admin,path + '/items'),200);
  await response<PlanScenario>(await f.request(f.member,drafts,'POST',{
    version:1,edits:[{issueId:issue.id,revision:items[0]!.revision,patch:{storyPoints:3}}],
  }),201);
  const deactivate = await f.db.pool.query("UPDATE users SET active=false,deleted_at=now() WHERE id=$1",[f.member.id]);
  assert.equal(deactivate.rowCount,1);
  const review = await response<PlanDraftReview>(await f.request(f.admin,drafts),200);
  assert.deepEqual(review.items.map(({author}) => author),[null]);
  const commit = await response<{committed:number}>(await f.request(f.admin,drafts + '/commit','POST',{
    version:review.version,issueIds:[issue.id],
  }),200);
  assert.equal(commit.committed,1);
});

test('Plans pages dependencies when both the issue scope and link set are large', async t => {
  const f = await issueFixture(t);
  const {id:projectId} = await seedPerfIssues(f.db.pool,'CARGO',4_200,{analyze:false});
  await f.db.pool.query(
    "INSERT INTO project_members (project_id,user_id,role) VALUES ($1,$2,'admin'),($1,$3,'member')",
    [projectId,f.admin.id,f.member.id]);
  await f.db.pool.query(
    "UPDATE issues SET target_start='2029-06-01',target_end='2029-06-14' WHERE project_id=$1",[projectId]);
  await f.db.pool.query(
    "INSERT INTO issue_links(source_id,target_id,kind) SELECT a.id,b.id,'blocks' FROM issues a JOIN issues b " +
    'ON a.project_id=b.project_id AND b.number=a.number+1 WHERE a.project_id=$1',[projectId]);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Приёмка грузов',sources:[{kind:'project',id:projectId}],access:'authenticated',
  }),201);
  const path = '/plans/' + plan.id;
  const list = (cursor = '') => f.request(f.member,path + '/dependencies?limit=25' + cursor)
    .then(result => response<Page<PlanDependency>>(result,200));
  const first = await list();
  assert.ok(first.nextCursor);
  await rejected(await f.request(f.admin,path + '/dependencies?cursor=' + first.nextCursor),400,'INVALID_INPUT');
  await rejected(await f.request(f.member,path + '/dependencies?cursor=' + first.nextCursor.slice(1)),400,'INVALID_INPUT');
  const second = await list('&cursor=' + first.nextCursor);
  assert.equal(first.items.length,25);
  assert.equal(second.items.length,25);
  const links = [...first.items,...second.items];
  assert.equal(new Set(links.map(({id}) => id)).size,50);
  assert.ok(links.every(({conflict}) => conflict));
  const summary = await response<PlanWorkSummary>(await f.request(f.member,path + '/summary'),200);
  assert.equal(summary.dependencyConflicts,4_199);
});

type F = Awaited<ReturnType<typeof issueFixture>>;
const issue = async (f:F, projectId:string, title:string, extensions:Record<string,unknown> = {}) =>
  response<Issue>(await f.request(f.admin,'/projects/' + projectId + '/issues','POST',{title,extensions}),201);
const board = async (f:F, projectId:string, name:string) =>
  response<Board>(await f.request(f.admin,'/projects/' + projectId + '/boards','POST',{name,kind:'scrum'}),201);
const sprint = async (f:F, boardId:string, name:string, startDate:string, endDate:string) =>
  response<{id:string}>(await f.request(f.admin,'/boards/' + boardId + '/sprints','POST',{name,startDate,endDate}),201);
const text = async (res:Response) => ({status:res.status,body:await res.text()});

test('a shared plan hides project issues, links, sprints and resources across all read routes', async t => {
  const f = await issueFixture(t);
  const vault = await f.project('VAULT');
  const member = await f.request(f.member,'/projects/' + vault.id);
  assert.equal(member.status,404,'member must not see VAULT');
  const secret = await issue(f,vault.id,'Секретная перевозка',{storyPoints:3,targetDates:{start:'2029-05-01',end:'2029-05-03'}});
  const visible = await issue(f,f.main.id,'Видимая в чужом спринте',{storyPoints:2,targetDates:{start:'2029-05-01',end:'2029-05-03'}});
  const blocker = await issue(f,f.main.id,'Блокирует секретную',{targetDates:{start:'2029-04-20',end:'2029-05-20'}});
  const vaultBoard = await board(f,vault.id,'Сейфовая доска');
  const vaultSprint = await sprint(f,vaultBoard.id,'Тайный спринт','2029-05-07','2029-05-18');
  await f.db.pool.query('UPDATE issues SET board_sprint_id=$1 WHERE id=ANY($2::uuid[])',[vaultSprint.id,[visible.id,secret.id]]);
  await f.db.pool.query(`INSERT INTO issue_links(source_id,target_id,kind) VALUES ($1,$2,'blocks'),($2,$3,'blocks')`,
    [blocker.id,secret.id,visible.id]);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Причал и сейф',sources:[{kind:'project',id:f.main.id},{kind:'project',id:vault.id},{kind:'board',id:vaultBoard.id}],
    shares:[{kind:'user',id:f.member.id,role:'editor'}],
  }),201);
  const own = await response<Plan>(await f.request(f.member,'/plans','POST',{
    name:'Только причал',sources:[{kind:'project',id:f.main.id}],
  }),201);
  const path = '/plans/' + plan.id;
  const hiddenTeam = {id:randomUUID(),name:'Команда сейфа',teamId:null,boardId:vaultBoard.id,unit:'points',capacity:10,members:2,
    iterationDays:14,issueIds:[]};
  const shownTeam = {id:randomUUID(),name:'Причальная бригада',teamId:null,boardId:null,unit:'points',capacity:10,members:2,
    iterationDays:14,issueIds:[visible.id,secret.id]};
  const iterations = [
    {id:randomUUID(),teamId:hiddenTeam.id,sprintId:vaultSprint.id,name:'Сейф',start:'2029-05-07',end:'2029-05-18',capacity:null},
    {id:randomUUID(),teamId:shownTeam.id,sprintId:null,name:'Май',start:'2029-04-30',end:'2029-05-11',capacity:null},
  ];
  await response(await f.request(f.admin,path + '/planning','PUT',{
    version:plan.version,teams:[hiddenTeam,shownTeam],iterations,allocations:[],releases:[],
  }),200);
  const forbidden = [vault.id,secret.id,vaultSprint.id,vaultBoard.id,hiddenTeam.id,'VAULT','Тайный спринт','Команда сейфа',
    'Секретная перевозка','Сейфовая доска',iterations[0]!.id];
  const reads = ['','/items?limit=100','/items?limit=100&groupBy=sprint','/summary','/dependencies?limit=100','/capacity','/planning',
    '/export.csv','/embed','/grouping-fields','/export-policy','/views','/scenarios',
    '/scenarios/' + plan.defaultScenarioId + '/drafts','/draft-options?projectId=' + f.main.id];
  for (const read of reads) {
    const {status,body} = await text(await f.request(f.member,path + read));
    assert.equal(status,200,read);
    for (const value of forbidden) assert.ok(!body.toLowerCase().includes(value.toLowerCase()),
      read + ' exposes hidden plan data');
  }
  const summary = await response<PlanWorkSummary>(await f.request(f.member,path + '/summary'),200);
  const ownSummary = await response<PlanWorkSummary>(await f.request(f.member,'/plans/' + own.id + '/summary'),200);
  assert.deepEqual(summary,ownSummary);
  const capacity = await response<PlanCapacity>(await f.request(f.member,path + '/capacity'),200);
  const adminCapacity = await response<PlanCapacity>(await f.request(f.admin,path + '/capacity'),200);
  assert.deepEqual(capacity.iterations.map(({planned}) => planned),[2]);
  assert.equal(adminCapacity.iterations.find(({id}) => id === iterations[1]!.id)?.planned,5);
  for (const endpoint of ['', '/summary']) {
    const missing = await text(await f.request(f.outsider,'/plans/' + randomUUID() + endpoint));
    const unshared = await text(await f.request(f.outsider,path + endpoint));
    assert.equal(missing.status,404);
    assert.deepEqual(unshared,missing);
  }
});

test('draft application rechecks the plan after an issue move, sprint deletion and project archive', async t => {
  const f = await issueFixture(t);
  const depot = await f.project('DEPOT');
  const relay = await f.project('RELAY');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member'),($3,$2,'member')",[depot.id,f.member.id,relay.id]);
  const moved = await issue(f,f.main.id,'Перевести рейс',{storyPoints:2});
  const sprinted = await issue(f,f.main.id,'Погрузка в спринт',{storyPoints:3});
  const archivedWork = await issue(f,depot.id,'Склад закрывается',{storyPoints:1});
  const successor = await issue(f,f.main.id,'После переезда',{storyPoints:1});
  await f.db.pool.query("INSERT INTO issue_links(source_id,target_id,kind) VALUES ($1,$2,'blocks')",[moved.id,successor.id]);
  const shipBoard = await board(f,f.main.id,'Причальная доска');
  const doomed = await sprint(f,shipBoard.id,'Удаляемый спринт','2029-05-07','2029-05-18');
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Переезд',sources:[{kind:'project',id:f.main.id},{kind:'project',id:depot.id}],
    shares:[{kind:'user',id:f.member.id,role:'editor'}],
  }),201);
  const path = '/plans/' + plan.id;
  const team = {id:randomUUID(),name:'Бригада',teamId:null,boardId:null,unit:'points',capacity:20,members:2,iterationDays:14,
    issueIds:[moved.id,sprinted.id,archivedWork.id,successor.id]};
  const iteration = {id:randomUUID(),teamId:team.id,sprintId:null,name:'Май',start:'2029-04-30',end:'2029-05-25',capacity:null};
  await response(await f.request(f.admin,path + '/planning','PUT',{version:plan.version,teams:[team],iterations:[iteration],allocations:[],releases:[]}),200);
  const preview = await response<PlanScheduleResult>(await f.request(f.admin,path + '/auto-schedule','POST',{start:'2029-04-30'}),200);
  const change = (id:string) => preview.changes.find(({issueId}) => issueId === id)!;
  const drafts = path + '/scenarios/' + plan.defaultScenarioId + '/drafts';
  const staged = await response<PlanScenario>(await f.request(f.admin,drafts,'POST',{version:1,edits:[
    ...[moved,archivedWork,successor].map(({id}) => ({issueId:id,revision:change(id).revision,patch:{targetDates:change(id).patch}})),
    {issueId:sprinted.id,revision:change(sprinted.id).revision,patch:{sprintId:doomed.id,targetDates:change(sprinted.id).patch}},
  ]}),201);
  const {types} = await response<IssueOptions>(await f.request(f.admin,'/projects/' + relay.id + '/issue-options'),200);
  await response(await f.request(f.admin,'/issues/' + moved.key + '/move','POST',{projectId:relay.id,typeId:types.find(type => type.isDefault)!.id}),200);
  const deletion = await f.request(f.admin,'/boards/' + shipBoard.id + '/sprints/' + doomed.id,'DELETE');
  assert.equal(deletion.status,204);
  await response(await f.request(f.admin,'/projects/' + depot.id,'PATCH',{archived:true}),200);
  for (const actor of [f.admin,f.member])
    for (const read of ['/items?limit=100','/summary','/capacity','/dependencies?limit=100','/export.csv'])
      assert.equal((await f.request(actor,path + read)).status,200,read);
  await response(await f.request(f.admin,path + '/auto-schedule','POST',{start:'2029-04-30'}),200);
  assert.equal((await f.request(f.admin,path + '/auto-schedule','POST',{start:'2029-04-30',issueIds:[moved.id]})).status,404);
  const review = await response<PlanDraftReview>(await f.request(f.admin,drafts),200);
  assert.equal(review.version,staged.version);
  for (const {id} of [moved,sprinted,archivedWork]) await rejected(
    await f.request(f.admin,drafts + '/commit','POST',{version:review.version,issueIds:[id]}),409,'PLAN_DRAFT_UNAVAILABLE');
  assert.equal(review.items.find(({issueId}) => issueId === moved.id)?.outsidePlan,true);
  await response(await f.request(f.admin,drafts + '/commit','POST',{version:review.version,issueIds:[successor.id]}),200);
});

test('two editors can stage and commit only against the current versions', async t => {
  const f = await issueFixture(t);
  const items = [await issue(f,f.main.id,'Первая',{storyPoints:1}),await issue(f,f.main.id,'Вторая',{storyPoints:2})];
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Гонка',sources:[{kind:'project',id:f.main.id}],shares:[{kind:'user',id:f.member.id,role:'editor'}],
  }),201);
  const path = '/plans/' + plan.id;
  const drafts = path + '/scenarios/' + plan.defaultScenarioId + '/drafts';
  const page = await response<Page<PlanWorkItem>>(await f.request(f.admin,path + '/items'),200);
  const revision = (id:string) => page.items.find(item => item.id === id)!.revision;
  const stage = (actor:F['admin'], index:number) => f.request(actor,drafts,'POST',{version:1,edits:[
    {issueId:items[index]!.id,revision:revision(items[index]!.id),patch:{storyPoints:10+index}},
  ]});
  const staged = (await Promise.all([stage(f.admin,0),stage(f.member,1)])).map(res => res.status).sort();
  const scenario = await response<PlanScenario>(await f.request(f.admin,path + '/scenarios/' + plan.defaultScenarioId),200);
  const second = await response<PlanScenario>(await f.request(f.member,drafts,'POST',{version:scenario.version,edits:items.map(
    ({id}, index) => ({issueId:id,revision:revision(id),patch:{storyPoints:11+index}}),
  )}),201);
  const commit = (actor:F['admin'], id:string) => f.request(actor,drafts + '/commit','POST',{version:second.version,issueIds:[id]});
  const committed = (await Promise.all([commit(f.admin,items[0]!.id),commit(f.member,items[1]!.id)])).map(res => res.status).sort();
  assert.equal((await commit(f.member,items[1]!.id)).status,409);
  const current = await response<Plan>(await f.request(f.admin,path),200);
  const patches = (await Promise.all([
    f.request(f.admin,path,'PATCH',{version:current.version,name:'Гонка 1'}),
    f.request(f.admin,path + '/planning','PUT',{version:current.version,teams:[],iterations:[],allocations:[],releases:[]}),
  ])).map(res => res.status).sort();
  assert.deepEqual(staged,[201,409]);
  assert.deepEqual(committed,[200,409]);
  assert.deepEqual(patches,[200,409]);
});
