import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import type {Board, Issue, IssueOptions, Page, Plan, PlanDraftCreateResult, PlanDraftReview, PlanScenario, PlanWorkItem, Sprint} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

async function sandbox(t:TestContext) {
  const f = await issueFixture(t);
  const board = await response<Board>(await f.request(f.admin,'/projects/' + f.main.id + '/boards','POST',{
    name:'Планирование отправок',kind:'scrum',
  }),201);
  const sprintPath = '/boards/' + board.id + '/sprints';
  const sprint = await response<Sprint>(await f.request(f.admin,sprintPath,'POST',{name:'Подготовка пропусков'}),201);
  const options = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const create = async (title:string,typeId?:string) =>
    response<Issue>(await f.request(f.member,f.list,'POST',{title,...(typeId && {typeId})}),201);
  const parent = await create('Переход на новый график',options.types.find(type => type.epic)!.id);
  const issue = await create('Отправить маршрутные листы бригаде');
  const plan = await response<Plan>(await f.request(f.member,'/plans','POST',{
    name:'Ввод графика доставки',sources:[{kind:'board',id:board.id}],access:'authenticated',
  }),201);
  const path = '/plans/' + plan.id;
  const drafts = path + '/scenarios/' + plan.defaultScenarioId + '/drafts';
  const items = async () => (await response<Page<PlanWorkItem>>(await f.request(f.member,path + '/items'),200)).items;
  const review = async () => response<PlanDraftReview>(await f.request(f.member,drafts),200);
  const revision = (await items()).find(row => row.id === issue.id)!.revision;
  const patch = {parentId:parent.id,sprintId:sprint.id,storyPoints:8,targetDates:{start:'2029-05-02',end:'2029-05-12'}};
  const stage = (version:number,edits = [{issueId:issue.id,revision,patch}]) =>
    f.request(f.member,drafts,'POST',{version,edits});
  const createDraft = async (version:number,title:string) => response<PlanDraftCreateResult>(await f.request(f.member,drafts + '/create','POST',{
    version,projectId:f.main.id,issue:{title,parentId:parent.id},
  }),201);
  const commit = (version:number,ids:string[]) => f.request(f.member,drafts + '/commit','POST',{version,issueIds:ids});
  const live = async () => {
    const {rows:[item]} = await f.db.pool.query<{parent:string|null;sprint:string|null}>(
      'SELECT parent_id AS parent,board_sprint_id AS sprint FROM issues WHERE id=$1',[issue.id],
    );
    return item;
  };
  const liveCount = async () => (await response<Page<Issue>>(await f.request(f.admin,f.list),200)).items.length;
  return {f,sprint,sprintPath,issue,parent,path,drafts,items,review,revision,patch,stage,createDraft,commit,live,liveCount};
}

test('sandbox previews parent and sprint with date and estimate, and saves a mixed selection atomically', async t => {
  const s = await sandbox(t);
  const {f,issue,parent,sprint,path,drafts,patch,revision} = s;
  await rejected(await s.stage(1,[{issueId:issue.id,revision,patch:{...patch,sprintId:'не UUID'}}]),400,'INVALID_INPUT');
  const hiddenProject = await f.project('DEPOT');
  const hiddenParent = await response<Issue>(await f.request(f.admin,'/projects/' + hiddenProject.id + '/issues','POST',{
    title:'Закрытый маршрут другого терминала',
  }),201);
  const unavailable = async (parentId:string) => response(await s.stage(1,[{issueId:issue.id,revision,patch:{...patch,parentId}}]),404);
  assert.deepEqual(await unavailable(hiddenParent.id),await unavailable(randomUUID()));
  const edited = await response<PlanScenario>(await s.stage(1),201);
  const pending = await s.createDraft(edited.version,'Уточнить окно выдачи пропусков');
  const spare = await s.createDraft(pending.version,'Согласовать разгрузку в запасном депо');
  await rejected(await f.request(f.viewer,drafts + '/commit','POST',{version:spare.version,issueIds:[issue.id]}),403,'FORBIDDEN');

  const preview = (await s.items()).find(item => item.id === issue.id);
  assert.equal(preview?.draftKind,'update');
  assert.equal(preview?.parentId,parent.id);
  assert.equal(preview?.sprintId,sprint.id);
  assert.equal(preview?.estimate,8);
  assert.deepEqual(preview?.targetDates,patch.targetDates);
  const isolated = await response<Page<PlanWorkItem>>(await f.request(f.viewer,path + '/items'),200);
  assert.ok(!isolated.items.some(item => item.id === pending.id));
  const review = await s.review();
  assert.equal(review.items.find(item => item.issueId === pending.id)?.draftKind,'create');
  const update = review.items.find(item => item.issueId === issue.id);
  assert.equal(update?.canEdit,true);
  assert.deepEqual(update?.references,{
    parentId:{before:null,after:parent.key + ' · ' + parent.title},
    sprintId:{before:null,after:sprint.name},
  });
  assert.deepEqual(await s.live(),{parent:null,sprint:null});
  assert.equal(await s.liveCount(),2);

  const saved = await response<{version:number;committed:number}>(await s.commit(spare.version,[pending.id,issue.id]),200);
  assert.equal(saved.committed,2);
  assert.deepEqual(await s.live(),{parent:parent.id,sprint:sprint.id});
  assert.equal(await s.liveCount(),3);
  const remaining = await s.review();
  assert.deepEqual(remaining.items.map(item => item.issueId),[spare.id]);
  await response(await f.request(f.member,drafts,'POST',{
    version:saved.version,edits:[{issueId:spare.id,revision:remaining.items[0]!.revision,patch:null}],
  }),201);
  assert.deepEqual((await s.review()).items,[]);
  assert.equal(await s.liveCount(),3);
});

test('draft review resolves references for readers entitled to them and omits hidden identifiers', async t => {
  const f = await issueFixture(t);
  const restricted = await f.project('ROUTE');
  const restrictedPath = '/projects/' + restricted.id;
  const options = await response<IssueOptions>(await f.request(f.admin,restrictedPath + '/issue-options'),200);
  const parent = await response<Issue>(await f.request(f.admin,restrictedPath + '/issues','POST',{
    title:'Закрытый график следующего квартала',typeId:options.types.find(type => type.epic)!.id,
  }),201);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Подготовить открытую часть графика'}),201);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'График отгрузки',sources:[{kind:'project',id:f.main.id},{kind:'project',id:restricted.id}],
    shares:[{kind:'user',id:f.member.id,role:'editor'}],
  }),201);
  const base = '/plans/' + plan.id;
  const items = await response<Page<PlanWorkItem>>(await f.request(f.admin,base + '/items'),200);
  const revision = items.items.find(item => item.id === issue.id)!.revision;
  const drafts = base + '/scenarios/' + plan.defaultScenarioId + '/drafts';
  await response(await f.request(f.admin,drafts,'POST',{
    version:1,edits:[{issueId:issue.id,revision,patch:{parentId:parent.id,storyPoints:5}}],
  }),201);
  const hidden = await response<PlanDraftReview>(await f.request(f.member,drafts),200);
  const record = hidden.items[0]!;
  assert.equal(record.issueId,issue.id);
  assert.deepEqual(record.patch,{storyPoints:5});
  assert.equal(record.canEdit,false);
  assert.ok(!JSON.stringify(hidden).includes(parent.id));
  assert.ok(!JSON.stringify(hidden).includes(parent.title));
  const full = await response<PlanDraftReview>(await f.request(f.admin,drafts),200);
  assert.deepEqual(full.items[0]?.references?.parentId,{before:null,after:parent.key + ' · ' + parent.title});
  assert.equal(full.items[0]?.canEdit,true);
});

test('sandbox retains a mixed selection when write access is revoked or its sprint is completed', async t => {
  const s = await sandbox(t);
  const {f,issue,sprint,sprintPath} = s;
  const edited = await response<PlanScenario>(await s.stage(1),201);
  const pending = await s.createDraft(edited.version,'Перенести выпуск листов на утро');
  const ids = [pending.id,issue.id];

  const setRole = (role:'member'|'viewer') => f.db.pool.query(
    'UPDATE project_members SET role=$3 WHERE project_id=$1 AND user_id=$2',[f.main.id,f.member.id,role],
  );
  await setRole('viewer');
  await rejected(await s.commit(pending.version,ids),403,'FORBIDDEN');
  assert.deepEqual(await s.live(),{parent:null,sprint:null});
  assert.equal(await s.liveCount(),2);
  assert.equal((await s.review()).version,pending.version);
  await setRole('member');

  const active = sprintPath + '/' + sprint.id;
  await response(await f.request(f.admin,active + '/start','POST',{
    name:sprint.name,goal:'Открыть пропускной пункт',startDate:'2029-05-02',endDate:'2029-05-12',
  }),200);
  await response(await f.request(f.admin,active + '/complete','POST',{nextSprintId:null}),200);
  await rejected(await s.commit(pending.version,ids),409,'PLAN_DRAFT_UNAVAILABLE');
  assert.deepEqual(await s.live(),{parent:null,sprint:null});
  assert.equal(await s.liveCount(),2);
  const review = await s.review();
  assert.equal(review.version,pending.version);
  assert.deepEqual(new Set(review.items.map(item => item.issueId)),new Set(ids));
});
