import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, Page, Plan, PlanSavedView, PlanScenario} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

type Draft = {issueId:string; key:string; conflict:boolean; patch:Record<string,unknown>};
type Review = Page<Draft> & {version:number};

async function revision(f: Awaited<ReturnType<typeof issueFixture>>, id: string) {
  const {rows: [row]} = await f.db.pool.query<{revision:string}>(
    "SELECT (updated_at AT TIME ZONE 'UTC')::text AS revision FROM issues WHERE id=$1", [id],
  );
  return row!.revision;
}

test('scenarios isolate changes and a conflict rolls back the entire selected save', async t => {
  const f = await issueFixture(t);
  const create = async (title: string) => response<Issue>(await f.request(f.admin, f.list, 'POST', {title}), 201);
  const first = await create('Разгрузить контейнеры с вакциной');
  const second = await create('Проверить журнал температуры');
  const plan = await response<Plan>(await f.request(f.admin, '/plans', 'POST', {
    name: 'Резервный график', sources: [{kind:'project',id:f.main.id}],
  }), 201);
  const base = '/plans/' + plan.id + '/scenarios';
  const list = await response<Page<PlanScenario>>(await f.request(f.admin, base), 200);
  assert.deepEqual(list.items.map(({id,isDefault}) => ({id,isDefault})), [{id:plan.defaultScenarioId,isDefault:true}]);
  const scenario = await response<PlanScenario>(await f.request(f.admin, base, 'POST', {name:'Плохая погода'}), 201);
  const drafts = base + '/' + scenario.id + '/drafts';
  const originalFirst = await revision(f,first.id);
  const originalSecond = await revision(f,second.id);
  const edited = await response<PlanScenario>(await f.request(f.admin, drafts, 'POST', {version:scenario.version,edits:[
    {issueId:first.id,revision:originalFirst,patch:{targetDates:{start:'2027-01-11',end:'2027-01-15'}}},
    {issueId:second.id,revision:originalSecond,patch:{targetDates:{start:'2027-01-18',end:'2027-01-19'}}},
  ]}), 201);
  const copied = await response<PlanScenario>(await f.request(f.admin, base, 'POST', {
    name: 'Альтернативный график', copyFrom:scenario.id,
  }), 201);
  const review = (id: string) => f.request(f.admin, base + '/' + id + '/drafts').then(res => response<Review>(res, 200));
  assert.equal((await review(plan.defaultScenarioId)).items.length, 0);
  assert.equal((await review(copied.id)).items.length, 2);
  assert.equal((await review(scenario.id)).version, edited.version);
  const page = await response<Review>(await f.request(f.admin,drafts + '?limit=1'),200);
  assert.equal(page.items[0]?.issueId,first.id);
  assert.ok(page.nextCursor);
  const next = await response<Review>(await f.request(f.admin,drafts + '?limit=1&cursor=' + page.nextCursor),200);
  assert.equal(next.items[0]?.issueId,second.id);
  assert.equal(next.nextCursor,null);
  assert.equal((await response<Issue>(await f.request(f.admin, '/issues/' + first.key), 200)).extensions?.targetDates, undefined);

  await response<Issue>(await f.request(f.admin, '/issues/' + second.key, 'PATCH', {title:'Запросить журналы за декабрь'}), 200);
  await rejected(await f.request(f.admin, drafts + '/commit', 'POST', {
    version:edited.version,issueIds:[first.id,second.id],
  }), 409, 'PLAN_ISSUE_CONFLICT');
  const pending = await review(scenario.id);
  assert.equal(pending.items.find(item => item.issueId === second.id)?.conflict, true);
  assert.equal(pending.items.find(item => item.issueId === first.id)?.conflict, false);
  assert.equal(await revision(f,first.id), originalFirst);

  const saved = await response<{committed:number; version:number}>(await f.request(f.admin, drafts + '/commit', 'POST', {
    version:edited.version,issueIds:[first.id],
  }), 200);
  assert.equal(saved.committed, 1);
  const card = await response<Issue>(await f.request(f.admin, '/issues/' + first.key), 200);
  assert.deepEqual(card.extensions?.targetDates, {start:'2027-01-11',end:'2027-01-15'});
  const history = await response(await f.request(f.admin, '/issues/' + first.key + '/history'), 200);
  assert.match(JSON.stringify(history), /targetStart/);
  assert.deepEqual((await review(scenario.id)).items.map(item => item.issueId), [second.id]);
  assert.equal((await review(copied.id)).items.length, 2);
  await rejected(await f.request(f.admin, drafts + '/commit', 'POST', {version:edited.version,issueIds:[second.id]}), 409, 'CONFLICT');
  await rejected(await f.request(f.admin, drafts, 'POST', {version:saved.version,edits:[
    {issueId:second.id,revision:await revision(f,second.id),patch:{targetDates:{end:'2027-02-29'}}},
  ]}), 400, 'INVALID_INPUT');
  await response<PlanScenario>(await f.request(f.admin,drafts,'POST',{version:saved.version,edits:[
    {issueId:second.id,revision:originalSecond,patch:null},
  ]}),201);
  assert.deepEqual((await review(scenario.id)).items,[]);
  assert.equal((await response<Issue>(await f.request(f.admin,'/issues/' + second.key),200)).extensions?.targetDates,undefined);
});

test('draft review and scenario copying respect issue visibility independently of the plan share', async t => {
  const f = await issueFixture(t);
  const privateProject = await f.project('THRM');
  const issue = await response<Issue>(await f.request(f.admin, '/projects/' + privateProject.id + '/issues', 'POST', {
    title:'Внутренний журнал термодатчиков',
  }), 201);
  const plan = await response<Plan>(await f.request(f.admin, '/plans', 'POST', {
    name:'График доставки', sources:[{kind:'project',id:f.main.id},{kind:'project',id:privateProject.id}],
    access:'authenticated', shares:[{kind:'user',id:f.member.id,role:'editor'}],
  }), 201);
  const base = '/plans/' + plan.id + '/scenarios';
  const drafts = base + '/' + plan.defaultScenarioId + '/drafts';
  const edits = [{issueId:issue.id,revision:await revision(f,issue.id),patch:{targetDates:{end:'2027-03-07'}}}];
  const edited = await response<PlanScenario>(await f.request(f.admin, drafts, 'POST', {version:1,edits}), 201);
  assert.deepEqual((await response<Review>(await f.request(f.viewer, drafts), 200)).items, []);
  assert.deepEqual((await response<Review>(await f.request(f.member, drafts), 200)).items, []);
  await rejected(await f.request(f.viewer, drafts, 'POST', {version:edited.version,edits}), 403, 'FORBIDDEN');
  const denied = (id:string) => f.request(f.member, drafts + '/commit', 'POST', {
    version:edited.version,issueIds:[id],
  }).then(res => response(res, 404));
  assert.deepEqual(await denied(issue.id), await denied(randomUUID()));
  const copy = await response<PlanScenario>(await f.request(f.member, base, 'POST', {
    name:'Открытые перевозки',copyFrom:plan.defaultScenarioId,
  }), 201);
  assert.deepEqual((await response<Review>(await f.request(f.admin, base + '/' + copy.id + '/drafts'), 200)).items, []);
  const unknown = await response(await f.request(f.member, base + '/' + randomUUID() + '/drafts'), 404);
  const inaccessible = await response(await f.request(f.member, '/plans/' + randomUUID() + '/scenarios/' + copy.id + '/drafts'), 404);
  assert.deepEqual(unknown,inaccessible);
});

test('concurrent draft writers serialize and a later permission failure rolls back previously visited items', async t => {
  const f = await issueFixture(t);
  const regional = await f.project('REGION');
  const projectIds = [f.main.id,regional.id];
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')", [regional.id,f.member.id]);
  const issues = await Promise.all(projectIds.map(async (id,index) => response<Issue>(
    await f.request(f.admin,'/projects/' + id + '/issues','POST',{title:'Акт приёмки · секция ' + (index+1)}),201,
  )));
  issues.sort((a,b) => a.id.localeCompare(b.id));
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Приёмка по регионам', sources:projectIds.map(id => ({kind:'project',id})),
    shares:[{kind:'user',id:f.member.id,role:'editor'}],
  }),201);
  const drafts = '/plans/' + plan.id + '/scenarios/' + plan.defaultScenarioId + '/drafts';
  const edits = await Promise.all(issues.map(async ({id}) => ({
    issueId:id, revision:await revision(f,id), patch:{targetDates:{end:'2027-06-30'}, storyPoints:8},
  })));
  const edit = (version:number) => f.request(f.member,drafts,'POST',{version,edits});
  const pair = await Promise.all([edit(1),edit(1)]);
  assert.deepEqual(pair.map(result => result.status).sort(),[201,409]);
  const staged = await response<PlanScenario>(pair.find(result => result.status === 201)!,201);

  await f.db.pool.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2", [issues[1]!.projectId,f.member.id]);
  const commit = (actor: typeof f.member) => f.request(actor,drafts + '/commit','POST',{
    version:staged.version,issueIds:issues.map(({id}) => id),
  });
  await rejected(await commit(f.member),403,'FORBIDDEN');
  for (const [index, issue] of issues.entries()) assert.equal(await revision(f,issue.id),edits[index]!.revision);
  const stillPending = await response<Review>(await f.request(f.member,drafts),200);
  assert.equal(stillPending.items.length,2);
  assert.equal(stillPending.version,staged.version);
  await response(await commit(f.admin),200);
  const {rows:[eventCount]} = await f.db.pool.query<{count:number}>(
    `SELECT count(*)::integer AS count FROM outbox_events WHERE type='plans.changed'
     AND payload->>'planId'=$1 AND payload->>'operation'='committed'`, [plan.id],
  );
  assert.equal(eventCount?.count,1);
  for (const issue of issues) {
    const card = await response<Issue>(await f.request(f.admin,'/issues/' + issue.key),200);
    assert.equal(card.extensions?.storyPoints,8);
    assert.deepEqual(card.extensions?.targetDates,{start:null,end:'2027-06-30'});
  }
});

test('saved views are visible to plan readers and reject stale updates', async t => {
  const f = await issueFixture(t);
  const plan = await response<Plan>(await f.request(f.admin, '/plans', 'POST', {
    name:'Планы склада',sources:[{kind:'project',id:f.main.id}],access:'authenticated',
  }), 201);
  const path = '/plans/' + plan.id + '/views';
  const settings = {kind:'timeline',groupBy:'team',colorBy:'priority',rollups:true,showCompleted:false};
  const saved = await response<PlanSavedView>(await f.request(f.admin, path, 'POST', {
    name:'Команды по приоритету', settings,
  }), 201);
  assert.deepEqual(saved.settings, settings);
  const first = await response<Page<PlanSavedView>>(await f.request(f.viewer,path + '?limit=1'),200);
  assert.deepEqual(first.items,[saved]);
  assert.equal(first.nextCursor,null);
  const entry = path + '/' + saved.id;
  await rejected(await f.request(f.viewer, entry, 'PATCH', {version:saved.version,name:'Только склад'}), 403, 'FORBIDDEN');
  const updated = await response<PlanSavedView>(await f.request(f.admin, entry, 'PATCH', {version:saved.version,name:'По складам'}), 200);
  await rejected(await f.request(f.admin, entry, 'PATCH', {version:saved.version,name:'Старое название'}), 409, 'CONFLICT');
  await rejected(await f.request(f.admin, entry, 'PATCH', {version:updated.version,settings:{...settings,groupBy:'!'}}), 400, 'INVALID_INPUT');
  await response(await f.request(f.admin, entry + '?version=' + updated.version, 'DELETE'), 204);
  assert.deepEqual((await response<Page<PlanSavedView>>(await f.request(f.viewer,path),200)).items,[]);
  assert.deepEqual(
    await response(await f.request(f.viewer,entry),404),
    await response(await f.request(f.viewer,path + '/' + randomUUID()),404),
  );
});
