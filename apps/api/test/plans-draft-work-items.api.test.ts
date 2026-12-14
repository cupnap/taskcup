import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Board, Issue, IssueOptions, Page, Plan, PlanDraftCreateResult, PlanScenario, PlanWorkItem, Sprint} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('a new plan work item is isolated in its scenario until selected for save', async t => {
  const f = await issueFixture(t);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Подготовка северного терминала',sources:[{kind:'project',id:f.main.id}],access:'authenticated',
  }),201);
  const path = '/plans/' + plan.id;
  const scenario = await response<PlanScenario>(await f.request(f.admin,path + '/scenarios','POST',{name:'Запасной график'}),201);
  const drafts = path + '/scenarios/' + scenario.id + '/drafts';
  const input = {version:scenario.version,projectId:f.main.id,issue:{title:'Перенести журнал приёмки в новый терминал'}};
  await rejected(await f.request(f.admin,drafts + '/create','POST',{...input,projectId:'мусор'}),400,'INVALID_INPUT');
  await rejected(await f.request(f.viewer,drafts + '/create','POST',input),403,'FORBIDDEN');
  const pending = await response<{id:string;version:number}>(await f.request(f.admin,drafts + '/create','POST',input),201);
  const items = async (query = '') => (await response<Page<PlanWorkItem>>(await f.request(f.admin,path + '/items' + query),200)).items;
  assert.equal((await items()).length,0);
  assert.deepEqual((await items('?scenarioId=' + scenario.id)).map(item => [item.id,item.title]),[[pending.id,input.issue.title]]);
  const summary = (scenarioId:string) =>
    f.request(f.admin,path + '/summary?scenarioId=' + scenarioId).then(result => response<{total:number}>(result,200));
  assert.equal((await summary(scenario.id)).total,1);
  assert.equal((await summary(plan.defaultScenarioId)).total,0);
  assert.equal((await response<Page<Issue>>(await f.request(f.admin,f.list),200)).items.length,0);
  await rejected(await f.request(f.admin,drafts + '/commit','POST',{version:scenario.version,issueIds:[pending.id]}),409,'CONFLICT');
  await response(await f.request(f.admin,drafts + '/commit','POST',{version:pending.version,issueIds:[pending.id]}),200);
  assert.deepEqual((await response<Page<Issue>>(await f.request(f.admin,f.list),200)).items.map(({title}) => title),[input.issue.title]);
});

test('summary detects dates beyond a parent and a dependency spanning rolled up descendants', async t => {
  const f = await issueFixture(t);
  const options = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const board = await response<Board>(await f.request(f.admin,'/projects/' + f.main.id + '/boards','POST',{
    name:'Ввод терминала',kind:'scrum',
  }),201);
  const sprints = '/boards/' + board.id + '/sprints';
  const sprint = await response<Sprint>(await f.request(f.admin,sprints,'POST',{name:'Приёмка весов'}),201);
  await response(await f.request(f.admin,sprints + '/' + sprint.id + '/start','POST',{
    name:sprint.name,goal:'Проверить грузовой маршрут',startDate:'2029-08-16',endDate:'2029-08-19',
  }),200);
  const epicType = options.types.find(({epic}) => epic)!;
  const create = async (title: string, fields:Record<string,unknown>) =>
    response<Issue>(await f.request(f.admin,f.list,'POST',{title,...fields}),201);
  const epic = await create('Приёмка терминала',{typeId:epicType.id,extensions:{targetDates:{end:'2029-08-16'}}});
  const child = await create('Контроль весов',{parentId:epic.id,extensions:{targetDates:{start:'2029-08-15',end:'2029-08-20'}}});
  const otherEpic = await create('Распределение рейсов',{typeId:epicType.id});
  await create('Проверка пропусков',{parentId:otherEpic.id,extensions:{targetDates:{start:'2029-08-14',end:'2029-08-21'}}});
  const downstream = await create('Запуск первых рейсов',{extensions:{targetDates:{start:'2029-08-20',end:'2029-08-24'}}});
  await response(await f.request(f.admin,'/issues/' + otherEpic.key + '/links','POST',{targetKey:downstream.key,type:'blocks'}),201);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Ввод терминала',sources:[{kind:'project',id:f.main.id}],
  }),201);
  const path = '/plans/' + plan.id;
  const items = async () => (await response<Page<PlanWorkItem>>(await f.request(f.admin,path + '/items'),200)).items;
  const revision = (await items()).find(item => item.id === child.id)!.revision;
  const drafts = path + '/scenarios/' + plan.defaultScenarioId + '/drafts';
  await response(await f.request(f.admin,drafts,'POST',{
    version:1,edits:[{issueId:child.id,revision,patch:{sprintId:sprint.id}}],
  }),201);
  const summary = await response<Record<string,number>>(await f.request(f.admin,path + '/summary'),200);
  assert.equal(summary.dependencyConflicts,1);
  assert.equal(summary.parentDateConflicts,1);
  assert.equal(summary.sprintDateConflicts,1);
  assert.ok((await items()).find(item => item.id === child.id)?.warnings.includes('sprintDates'));
});

test('a draft child requires its selected new parent and persists both with their final hierarchy', async t => {
  const f = await issueFixture(t);
  const {types} = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Переезд терминала',sources:[{kind:'project',id:f.main.id}],
  }),201);
  const drafts = '/plans/' + plan.id + '/scenarios/' + plan.defaultScenarioId + '/drafts';
  const stage = async (version:number,issue:Record<string,unknown>) =>
    response<PlanDraftCreateResult>(await f.request(f.admin,drafts + '/create','POST',{version,projectId:f.main.id,issue}),201);
  const parent = await stage(1,{title:'Открыть терминал',typeId:types.find(type => type.epic)!.id});
  const child = await stage(parent.version,{title:'Установить табло отправлений',parentId:parent.id});
  const commit = (issueIds:string[]) => f.request(f.admin,drafts + '/commit','POST',{version:child.version,issueIds});
  await rejected(await commit([child.id]),409,'PLAN_DRAFT_PARENT_REQUIRED');
  assert.equal((await response<Page<Issue>>(await f.request(f.admin,f.list),200)).items.length,0);
  await response(await commit([child.id,parent.id]),200);
  const {items:[savedChild,savedParent]} = await response<Page<Issue>>(await f.request(f.admin,f.list),200);
  assert.equal(savedChild?.parentId,savedParent?.id);
  assert.equal(savedChild?.title,'Установить табло отправлений');
});
