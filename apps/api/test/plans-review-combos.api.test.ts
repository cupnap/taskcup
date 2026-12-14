import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Board, Issue, IssueOptions, Page, Plan, PlanCapacity, PlanDraftCreateResult, PlanDraftReview, PlanScenario,
  PlanScheduleResult, PlanWorkItem} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('editors share sandbox changes, copy draft hierarchies and save with their own permissions', async t => {
  const f = await issueFixture(t);
  const {types} = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Перевезти контейнеры'}),201);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Копия сценария',sources:[{kind:'project',id:f.main.id}],access:'authenticated',
    shares:[{kind:'user',id:f.member.id,role:'editor'}],
  }),201);
  const path = '/plans/' + plan.id;
  const drafts = path + '/scenarios/' + plan.defaultScenarioId + '/drafts';
  const epic = await response<PlanDraftCreateResult>(await f.request(f.admin,drafts + '/create','POST',{
    version:1,projectId:f.main.id,issue:{title:'Новый эпик',typeId:types.find(type => type.epic)!.id},
  }),201);
  const child = await response<PlanDraftCreateResult>(await f.request(f.admin,drafts + '/create','POST',{
    version:epic.version,projectId:f.main.id,issue:{title:'Подготовить терминал',parentId:epic.id},
  }),201);
  const items = await response<Page<PlanWorkItem>>(await f.request(f.admin,path + '/items'),200);
  const revision = items.items.find(item => item.id === issue.id)!.revision;
  const staged = await response<PlanScenario>(await f.request(f.admin,drafts,'POST',{
    version:child.version,edits:[{issueId:issue.id,revision,patch:{parentId:epic.id}}],
  }),201);
  const copy = await response<PlanScenario>(await f.request(f.member,path + '/scenarios','POST',{
    name:'Копия участника',copyFrom:plan.defaultScenarioId,
  }),201);
  const copyDrafts = path + '/scenarios/' + copy.id + '/drafts';
  const review = await response<PlanDraftReview>(await f.request(f.member,copyDrafts),200);
  assert.equal(review.items.length,3);
  const copiedEpic = review.items.find(item => item.title === 'Новый эпик')!;
  const copiedChildren = review.items.filter(item => item !== copiedEpic);
  assert.ok(copiedChildren.every(item => item.patch.parentId === copiedEpic.issueId && item.canEdit));
  assert.ok(review.items.every(item => item.author?.id === f.admin.id));
  const preview = await response<Page<PlanWorkItem>>(await f.request(f.member,path + '/items?scenarioId=' + copy.id),200);
  assert.equal(preview.items.find(item => item.id === issue.id)?.parentId,copiedEpic.issueId);
  const viewer = await response<Page<PlanWorkItem>>(await f.request(f.viewer,path + '/items?scenarioId=' + copy.id),200);
  assert.deepEqual(viewer.items.map(item => item.id),[issue.id]);
  await rejected(await f.request(f.viewer,copyDrafts + '/commit','POST',{version:review.version,issueIds:[issue.id]}),403,'FORBIDDEN');
  const commit = (ids:string[]) => f.request(f.member,copyDrafts + '/commit','POST',{version:review.version,issueIds:ids});
  await rejected(await commit([issue.id]),409,'PLAN_DRAFT_PARENT_REQUIRED');
  const saved = await response<{committed:number}>(await commit(review.items.map(item => item.issueId)),200);
  assert.equal(saved.committed,3);
  const live = await response<Page<Issue>>(await f.request(f.admin,f.list),200);
  const liveEpic = live.items.find(item => item.title === 'Новый эпик')!;
  assert.ok(live.items.filter(item => item !== liveEpic).every(item => item.parentId === liveEpic.id));
  assert.equal(liveEpic.author.id,f.member.id);
  assert.equal((await response<PlanDraftReview>(await f.request(f.admin,drafts),200)).version,staged.version);
});

test('review keeps archived and excluded drafts visible and discardable', async t => {
  const f = await issueFixture(t);
  const create = async (title:string) => response<Issue>(await f.request(f.admin,f.list,'POST',{title}),201);
  const archived = await create('Сверить пломбы');
  const excluded = await create('Загрузить накладные');
  const moved = await create('Передать рейс другому терминалу');
  const destination = await f.project('RELAY');
  const {types} = await response<IssueOptions>(await f.request(f.admin,'/projects/' + destination.id + '/issue-options'),200);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Пломбы и накладные',sources:[{kind:'project',id:f.main.id}],
    shares:[{kind:'user',id:f.member.id,role:'editor'}],
  }),201);
  const path = '/plans/' + plan.id;
  const drafts = path + '/scenarios/' + plan.defaultScenarioId + '/drafts';
  const {items} = await response<Page<PlanWorkItem>>(await f.request(f.admin,path + '/items'),200);
  const edits = items.map(({id:issueId,revision}) => ({issueId,revision,patch:{storyPoints:5}}));
  const staged = await response<PlanScenario>(await f.request(f.admin,drafts,'POST',{version:1,edits}),201);
  assert.equal((await f.request(f.admin,'/issues/' + archived.key + '/archive','POST',{})).status,204);
  const movedIssue = await response<Issue>(await f.request(f.admin,'/issues/' + moved.key + '/move','POST',{
    projectId:destination.id,typeId:types.find(type => type.isDefault)!.id,
  }),200);
  const planEdit = await f.request(f.admin,path,'PATCH',{version:plan.version,exclusions:{...plan.exclusions,issueIds:[excluded.id]}});
  await response(planEdit,200);
  const review = await response<PlanDraftReview>(await f.request(f.admin,drafts),200);
  assert.deepEqual(new Set(review.items.map(item => item.issueId)),new Set([archived.id,excluded.id,moved.id]));
  assert.equal(review.items.find(item => item.issueId === moved.id)?.key,movedIssue.key);
  assert.ok(review.items.every(item => item.outsidePlan && !item.canEdit));
  const memberReview = await response<PlanDraftReview>(await f.request(f.member,drafts),200);
  assert.ok(!JSON.stringify(memberReview).includes(movedIssue.key));
  const discardAsMember = (issueId:string) => f.request(f.member,drafts,'POST',{
    version:staged.version,edits:[{issueId,revision:edits[0]!.revision,patch:null}],
  }).then(result => response(result,404));
  assert.deepEqual(await discardAsMember(moved.id),await discardAsMember(randomUUID()));
  await rejected(await f.request(f.admin,drafts + '/commit','POST',{
    version:review.version,issueIds:[archived.id],
  }),409,'PLAN_DRAFT_UNAVAILABLE');
  await response(await f.request(f.admin,drafts,'POST',{
    version:staged.version,edits:review.items.map(({issueId,revision}) => ({issueId,revision,patch:null})),
  }),201);
  assert.deepEqual((await response<PlanDraftReview>(await f.request(f.admin,drafts),200)).items,[]);
});

test('capacity counts only the board working days and subtracts holidays', async t => {
  const f = await issueFixture(t);
  const {path,team} = await calendarPlan(f);
  const iteration = {id:randomUUID(),teamId:team.id,sprintId:null,name:'Май',start:'2029-05-01',end:'2029-05-07',capacity:null};
  const allocation = {id:randomUUID(),iterationId:iteration.id,personId:f.member.id,kind:'leave',issueId:null,unit:'days',amount:1};
  await response(await f.request(f.admin,path + '/planning','PUT',{
    version:1,teams:[team],iterations:[iteration],allocations:[allocation],releases:[],
  }),200);
  const {iterations:[load]} = await response<PlanCapacity>(await f.request(f.admin,path + '/capacity'),200);
  assert.deepEqual(load?.people,[{personId:f.member.id,available:16,allocated:8}]);
  assert.equal(load?.allocated,5);
});

test('auto-schedule skips holidays and finishes on a working day within an explicit iteration', async t => {
  const f = await issueFixture(t);
  const {path,team} = await calendarPlan(f);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Сменная приёмка груза',extensions:{storyPoints:8},
  }),201);
  const iteration = {id:randomUUID(),teamId:team.id,sprintId:null,name:'Май',start:'2029-05-01',end:'2029-05-07',capacity:null};
  await response(await f.request(f.admin,path + '/planning','PUT',{
    version:1,teams:[{...team,issueIds:[issue.id]}],iterations:[iteration],allocations:[],releases:[],
  }),200);
  const schedule = await response<PlanScheduleResult>(await f.request(f.admin,path + '/auto-schedule','POST',{start:'2029-05-01'}),200);
  assert.deepEqual(schedule.unscheduled,[]);
  assert.deepEqual(schedule.changes.map(({patch}) => patch),[{start:'2029-05-03',end:'2029-05-06'}]);
});

test('generated iterations and a team without a board use working days', async t => {
  const f = await issueFixture(t);
  const {path,team} = await calendarPlan(f);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Открыть запасной пост',extensions:{storyPoints:8},
  }),201);
  const {version} = await response<{version:number}>(await f.request(f.admin,path + '/planning','PUT',{
    version:1,teams:[{...team,issueIds:[issue.id]}],iterations:[],allocations:[],releases:[],
  }),200);
  const preview = () => f.request(f.admin,path + '/auto-schedule','POST',{start:'2029-05-01'})
    .then(result => response<PlanScheduleResult>(result,200));
  assert.deepEqual((await preview()).changes.map(({patch}) => patch),[{start:'2029-05-03',end:'2029-05-06'}]);
  await f.db.pool.query('UPDATE worklog_settings SET days_per_week=6');
  await response(await f.request(f.admin,path + '/planning','PUT',{
    version,teams:[{...team,boardId:null,iterationDays:6,issueIds:[issue.id]}],iterations:[],allocations:[],releases:[],
  }),200);
  assert.deepEqual((await preview()).changes.map(({patch}) => patch),[{start:'2029-05-01',end:'2029-05-05'}]);
});

async function calendarPlan(f:Awaited<ReturnType<typeof issueFixture>>) {
  const board = await response<Board>(await f.request(f.admin,'/projects/' + f.main.id + '/boards','POST',{
    name:'Сменный календарь',kind:'scrum',
  }),201);
  await f.db.pool.query('UPDATE boards SET presentation=$2 WHERE id=$1',[board.id,{
    calendar:{timeZone:'Pacific/Auckland',weekdays:[2,4,7],holidays:['2029-05-01']},
  }]);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Сменная работа терминала',sources:[{kind:'board',id:board.id}],
  }),201);
  return {path:'/plans/' + plan.id,team:{
    id:randomUUID(),name:'Сменная бригада',teamId:null,boardId:board.id,unit:'points',capacity:10,members:1,iterationDays:7,
  }};
}
