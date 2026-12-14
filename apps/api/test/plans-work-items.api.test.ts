import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Board, Issue, IssueOptions, Page, Plan, PlanDependency, PlanWorkItem, PlanWorkSummary} from '@taskcup/shared';
import {settleBackfills} from '../src/core/backfills';
import {issueFixture, rejected, response} from './issues-fixture';

function planPath(id: string) {
  return '/plans/' + id;
}

test('a dependency follows its source issue into another project and respects both endpoints', async t => {
  const f = await issueFixture(t);
  const depot = await f.project('DEPOT');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')",[depot.id,f.viewer.id]);
  const source = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Согласовать температурный режим'}),201);
  const target = await response<Issue>(await f.request(f.admin,'/projects/' + depot.id + '/issues','POST',{
    title:'Зарегистрировать груз на складе',
  }),201);
  const {id:linkId} = await response<{id:string}>(await f.request(f.admin,'/issues/' + source.key + '/links','POST',{
    type:'blocks',targetKey:target.key,
  }),201);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Подготовка склада',access:'authenticated',sources:[{kind:'project',id:depot.id}],
  }),201);
  const path = planPath(plan.id) + '/dependencies';
  const dependencies = () => f.request(f.viewer,path).then(result => response<Page<PlanDependency>>(result,200));
  assert.deepEqual((await dependencies()).items,[]);

  const options = await response<IssueOptions>(await f.request(f.admin,'/projects/' + depot.id + '/issue-options'),200);
  const moved = await response<Issue>(await f.request(f.admin,'/issues/' + source.key + '/move','POST',{
    projectId:depot.id,typeId:options.types.find(({isDefault}) => isDefault)!.id,
  }),200);
  assert.deepEqual((await dependencies()).items,[{
    id:linkId,fromId:source.id,toId:target.id,fromKey:moved.key,toKey:target.key,conflict:false,
  }]);

  const security = await response<{id:string}>(await f.request(f.admin,'/projects/' + depot.id + '/permission-levels','POST',{
    name:'Только администраторы',principals:['role:admin'],
  }),201);
  await response(await f.request(f.admin,'/issues/' + target.key + '/security','PUT',{levelId:security.id}),204);
  assert.deepEqual((await dependencies()).items,[]);
  assert.equal((await response<Page<PlanDependency>>(await f.request(f.admin,path),200)).items[0]?.id,linkId);
});

test('dependency backfill, new links and concurrent issue moves agree on the source project', async t => {
  const f = await issueFixture(t);
  const depot = await f.project('DEPOT');
  const targetOptions = await response<IssueOptions>(await f.request(f.admin,'/projects/' + depot.id + '/issue-options'),200);
  const typeId = targetOptions.types.find(({isDefault}) => isDefault)!.id;
  const create = async (projectId:string,title:string) =>
    response<Issue>(await f.request(f.admin,'/projects/' + projectId + '/issues','POST',{title}),201);
  const sources:Issue[] = [];
  for (let n=1; n<=8; n++) sources.push(await create(f.main.id,'Грузовая ведомость № ' + n));
  const original = await create(depot.id,'Сверить вес перед отправлением');
  const during = await create(depot.id,'Закрыть ведомость погрузки');
  const ids = sources.map(({id}) => id);
  const {db:{pool}} = f;
  const insertLinks = (target:Issue) => pool.query(
    "INSERT INTO issue_links(source_id,target_id,kind) SELECT id,$2,'blocks' FROM unnest($1::uuid[]) source(id)",[ids,target.id],
  );
  await insertLinks(original);
  await pool.query("UPDATE issue_links SET plan_source_project_id=NULL WHERE source_id=ANY($1::uuid[])",[ids]);
  await pool.query("UPDATE core_backfills SET completed_at=NULL,last_id=NULL WHERE name='plans.dependency_projects'");
  await Promise.all([
    ...sources.map(source => f.request(f.admin,'/issues/' + source.key + '/move','POST',{projectId:depot.id,typeId})
      .then(result => response<Issue>(result,200))),
    ...ids.map(id => pool.query("INSERT INTO issue_links(source_id,target_id,kind) VALUES($1,$2,'blocks')",[id,during.id])),
    settleBackfills(pool),
  ]);
  const {rows:[result]} = await pool.query(
    `SELECT count(*)::int AS links, count(*) FILTER (WHERE plan_source_project_id IS DISTINCT FROM i.project_id)::int AS mismatches
     FROM issue_links l JOIN issues i ON i.id=l.source_id WHERE l.source_id=ANY($1::uuid[])`,[ids],
  );
  assert.deepEqual(result,{links:16,mismatches:0});
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Погрузка и отправление',sources:[{kind:'project',id:depot.id}],
  }),201);
  const path = planPath(plan.id) + '/dependencies';
  const first = await response<Page<PlanDependency>>(await f.request(f.admin,path + '?limit=10'),200);
  assert.ok(first.nextCursor);
  const second = await response<Page<PlanDependency>>(await f.request(f.admin,path + '?limit=10&cursor=' + first.nextCursor),200);
  assert.equal(second.nextCursor,null);
  assert.equal(new Set([...first.items,...second.items].map(({id}) => id)).size,16);
});

test('default issue pagination crosses project boundaries in both directions with completed work hidden', async t => {
  const f = await issueFixture(t);
  const depot = await f.project('DEPOT');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')",[depot.id,f.viewer.id]);
  const projects = [f.main.id,depot.id].sort();
  const expected:string[] = [];
  for (const project of projects) {
    for (let n=1; n<=4; n++) {
      const current = await response<Issue>(await f.request(f.admin,'/projects/' + project + '/issues','POST',{
        title:'Контейнер № ' + n,
      }),201);
      if (n === 2) await f.db.pool.query(
        "UPDATE issues SET status_id=(SELECT id FROM issue_statuses WHERE project_id=$2 AND category='done' LIMIT 1) WHERE id=$1",
        [current.id,project],
      );
      else expected.push(current.key);
    }
  }
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Очередь контейнеров',access:'authenticated',sources:projects.map(id => ({kind:'project',id})),
  }),201);
  for (const direction of ['asc','desc']) {
    const url = planPath(plan.id) + '/items?showCompleted=false&limit=2&direction=' + direction;
    const actual:string[] = [];
    let cursor = '';
    for (let page=0; page<3; page++) {
      const result = await response<Page<PlanWorkItem>>(await f.request(f.viewer,url + cursor),200);
      actual.push(...result.items.map(({key}) => key));
      if (page === 2) assert.equal(result.nextCursor,null);
      else assert.ok(result.nextCursor);
      cursor = '&cursor=' + result.nextCursor;
    }
    assert.deepEqual(actual,direction === 'asc' ? expected : [...expected].reverse());
  }
});

test('default issue pagination combines both participant grants without duplicate rows', async t => {
  const f = await issueFixture(t);
  const depot = await f.project('DEPOT');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')",[depot.id,f.viewer.id]);
  const projects = [f.main.id,depot.id].sort();
  const expected:string[] = [];
  for (const project of projects) {
    for (const [author,assignee] of [[true,false],[false,false],[false,true],[true,true]]) {
      const current = await response<Issue>(await f.request(f.admin,'/projects/' + project + '/issues','POST',{
        title:'Контейнер для северного причала',
      }),201);
      if (author || assignee) expected.push(current.key);
      await f.db.pool.query('UPDATE issues SET author_id=$2,assignee_id=$3 WHERE id=$1',[
        current.id,author ? f.viewer.id : f.admin.id,assignee ? f.viewer.id : null,
      ]);
    }
  }
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['author','assignee','role:admin'] WHERE action='issue.view'");
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Очередь контейнеров',access:'authenticated',sources:projects.map(id => ({kind:'project',id})),
  }),201);
  for (const direction of ['asc','desc']) {
    const url = planPath(plan.id) + '/items?limit=2&direction=' + direction;
    const actual:string[] = [];
    let cursor = '';
    for (let page=0; page<3; page++) {
      const result = await response<Page<PlanWorkItem>>(await f.request(f.viewer,url + cursor),200);
      actual.push(...result.items.map(({key}) => key));
      if (page === 2) assert.equal(result.nextCursor,null);
      else assert.ok(result.nextCursor);
      cursor = '&cursor=' + result.nextCursor;
    }
    assert.deepEqual(actual,direction === 'asc' ? expected : [...expected].reverse());
  }
});

test('Plans union project, board and saved filter sources as the reader and page each visible item once', async t => {
  const f = await issueFixture(t);
  const regional = await f.project('PORT');
  const secret = await f.project('VAULT');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [regional.id,f.viewer.id]);
  const create = async (projectId: string, title: string, patch: Record<string, unknown> = {}) =>
    response<Issue>(await f.request(f.admin, '/projects/' + projectId + '/issues', 'POST', {title,...patch}), 201);
  const shipping = await create(f.main.id,'Подготовить отправление термоконтейнера', {
    extensions:{targetDates:{start:'2029-04-02',end:'2029-04-10'}},
  });
  const port = await create(regional.id,'Зарегистрировать прибытие рефрижератора', {
    labels:['север'],extensions:{targetDates:{start:'2029-04-08',end:'2029-04-15'}},
  });
  await create(regional.id,'Ремонт погрузчика в запасном депо');
  const hidden = await create(secret.id,'Согласовать охрану секретного маршрута', {labels:['север']});
  const filter = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name:'Приёмка на севере',q:'labels = север',share:{kind:'all'},
  }), 201);
  const privateFilter = await response<{id: string}>(await f.request(f.admin, '/query/filters','POST',{
    name:'Охраняемый маршрут',q:'project = VAULT',
  }), 201);
  const board = await response<Board>(await f.request(f.admin,'/projects/' + f.main.id + '/boards','POST',{
    name:'Диспетчерская',kind:'scrum',filterId:filter.id,
  }), 201);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Северный маршрут',access:'authenticated',sources:[
      {kind:'project',id:f.main.id},{kind:'board',id:board.id},{kind:'filter',id:filter.id},{kind:'filter',id:privateFilter.id},
    ],
  }), 201);
  const endpoints = planPath(plan.id);
  for (const targetKey of [port.key,hidden.key])
    await response(await f.request(f.admin,'/issues/' + shipping.key + '/links','POST',{targetKey,type:'blocks'}), 201);

  const path = endpoints + '/items?limit=1';
  const first = await response<Page<PlanWorkItem>>(await f.request(f.viewer,path), 200);
  assert.ok(first.nextCursor);
  const second = await response<Page<PlanWorkItem>>(await f.request(f.viewer,path + '&cursor=' + first.nextCursor), 200);
  assert.deepEqual(new Set([...first.items,...second.items].map(({id}) => id)), new Set([shipping.id,port.id]));
  assert.equal(second.nextCursor,null);
  assert.ok([...first.items,...second.items].every(({canEdit}) => !canEdit));
  await rejected(await f.request(f.admin,path + '&cursor=' + first.nextCursor),400,'INVALID_INPUT');
  const byKey = await response<Page<PlanWorkItem>>(await f.request(f.viewer,endpoints + '/items?sort=key'),200);
  assert.deepEqual(byKey.items.map(({key}) => key),[port.key,shipping.key]);
  const dependencies = await response<Page<PlanDependency>>(await f.request(f.viewer,endpoints + '/dependencies'), 200);
  assert.deepEqual(dependencies.items.map(({fromId,toId,conflict}) => [fromId,toId,conflict]), [[shipping.id,port.id,true]]);
  const summary = await response<Record<string,number>>(await f.request(f.viewer,endpoints + '/summary'),200);
  assert.equal(summary.total,2);
  assert.equal(summary.scheduled,2);
  assert.equal(summary.dependencyConflicts,1);
  assert.deepEqual(await response<Page<PlanWorkItem>>(await f.request(f.outsider,path),200),{items:[],nextCursor:null});

  // Removing the filter share makes it unreadable both as a source and through the board.
  await response(await f.request(f.admin,'/query/filters/' + filter.id,'PATCH',{share:{kind:'private'}}),200);
  assert.deepEqual((await response<Page<PlanWorkItem>>(await f.request(f.viewer,path),200)).items.map(({id}) => id),[shipping.id]);
  assert.deepEqual((await response<Page<PlanDependency>>(await f.request(f.viewer,endpoints + '/dependencies'),200)).items,[]);
});

test('Plans roll up visible descendants across hierarchy levels, respect exclusion rules and isolate scenario dates', async t => {
  const f = await issueFixture(t);
  const options = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const epicType = options.types.find(({epic}) => epic)!;
  const subtaskType = options.types.find(({subtask}) => subtask)!;
  const create = async (title: string, patch: Record<string, unknown> = {}) =>
    response<Issue>(await f.request(f.admin,f.list,'POST',{title,...patch}),201);
  const epic = await create('Подготовка северного терминала',{typeId:epicType.id});
  const work = await create('Сделать пропуск для бригады',{parentId:epic.id});
  const child = await create('Подтвердить запись в журнале',{
    parentId:work.id,typeId:subtaskType.id,
    extensions:{targetDates:{start:'2029-08-12',end:'2029-08-20'},storyPoints:6,originalEstimate:7200},
  });
  const excluded = await create('Устаревшая схема погрузки',{
    parentId:epic.id,extensions:{targetDates:{start:'2028-01-01',end:'2030-02-02'},storyPoints:99},
  });
  const bugType = options.types.find(({name}) => name === 'Баг')!;
  await create('Проверить несовпадение габаритов',{typeId:bugType.id});
  const inProgress = options.statuses.find(({category}) => category === 'in_progress')!;
  const differentStatus = await create('Контроль готовности весового оборудования');
  await response(await f.request(f.admin,'/issues/' + differentStatus.key,'PATCH',{statusId:inProgress.id}),200);
  const archivedResolution = await create('Установка завершена',{parentId:epic.id,extensions:{storyPoints:13}});
  const done = options.statuses.find(({category}) => category === 'done')!;
  await response(await f.request(f.admin,'/issues/' + archivedResolution.key,'PATCH',{statusId:done.id}),200);
  await f.db.pool.query("UPDATE issues SET resolved_at=now()-interval '45 days' WHERE id=$1",[archivedResolution.id]);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Ввод терминала',sources:[{kind:'project',id:f.main.id}],
    exclusions:{typeIds:[bugType.catalogueId],statusIds:[inProgress.id],issueIds:[excluded.id],completedBeforeDays:30},
  }),201);
  const {rows:[scenario]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO plan_scenarios(plan_id,name) VALUES($1,'Поздний рейс') RETURNING id",[plan.id],
  );
  await f.db.pool.query(
    'INSERT INTO plan_drafts(scenario_id,issue_id,base,patch) VALUES ($1,$2,$3,$4)',
    [scenario!.id,child.id,{}, {targetDates:{end:'2029-08-21'},storyPoints:8}],
  );
  const path = planPath(plan.id) + '/items';
  const initial = await response<Page<PlanWorkItem>>(await f.request(f.admin,path),200);
  assert.deepEqual(initial.items.map(({id}) => id),[epic.id,work.id,child.id]);
  assert.deepEqual(initial.items.map(({parentId}) => parentId),[null,epic.id,work.id]);
  assert.deepEqual(initial.items.map(({start,end}) => [start,end]),Array.from({length:3},() => ['2029-08-12','2029-08-20']));
  assert.equal(initial.items[0]?.rolledUpEstimate,6);
  assert.equal(initial.items[0]?.rolledUpOriginalEstimate,7200);
  assert.equal(initial.items[0]?.ownStart,null);
  const draft = await response<Page<PlanWorkItem>>(await f.request(f.admin,path + '?scenarioId=' + scenario!.id),200);
  assert.equal(draft.items[0]?.end,'2029-08-21');
  assert.equal(draft.items[0]?.rolledUpEstimate,8);
  assert.equal(draft.items[2]?.originalEstimate,7200);
  const live = await response<Issue>(await f.request(f.admin,'/issues/' + child.key),200);
  assert.deepEqual(live.extensions?.targetDates,{start:'2029-08-12',end:'2029-08-20'});
  const sorted = await response<Page<PlanWorkItem>>(await f.request(f.admin,
    path + '?scenarioId=' + scenario!.id + '&sort=targetEnd&direction=desc&limit=1'),200);
  assert.equal(sorted.items[0]?.id,child.id);
  await rejected(await f.request(f.admin,path + '?sort=targetStart;&limit=1'),400,'INVALID_INPUT');
});

test('Plans work-item routes give identical 404s for hidden and missing plans and reject malformed list inputs', async t => {
  const f = await issueFixture(t);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Внутренний график',sources:[{kind:'project',id:f.main.id}],
  }),201);
  for (const endpoint of ['/items','/dependencies','/summary']) {
    const hidden = await response(await f.request(f.viewer,planPath(plan.id) + endpoint),404);
    const missing = await response(await f.request(f.viewer,planPath(randomUUID()) + endpoint),404);
    assert.deepEqual(hidden,missing);
    await rejected(await f.request(f.admin,planPath(plan.id) + endpoint + '?scenarioId=меридиан'),400,'INVALID_INPUT');
    await rejected(await f.request(f.admin,planPath(plan.id) + endpoint + '?scenarioId=' + randomUUID()),404,'NOT_FOUND');
  }
});

test('Plans hides restricted descendants from ancestor bars, estimates and dependencies after permissions change', async t => {
  const f = await issueFixture(t);
  const options = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const epic = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'График ротации терминала',typeId:options.types.find(({epic}) => epic)!.id,
  }),201);
  const child = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Закрытая закупка погрузочной платформы',parentId:epic.id,
    extensions:{targetDates:{start:'2028-02-24',end:'2029-01-05'},storyPoints:12},
  }),201);
  await response(await f.request(f.admin,'/issues/' + epic.key + '/links','POST',{targetKey:child.key,type:'blocks'}),201);
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/' + f.main.id + '/permission-levels','POST',{
    name:'Доступ закупочной комиссии',principals:['role:admin'],
  }),201);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Терминал',access:'authenticated',sources:[{kind:'project',id:f.main.id}],
  }),201);
  const url = planPath(plan.id);
  const view = (person: typeof f.viewer) => f.request(person,url + '/items').then(r => response<Page<PlanWorkItem>>(r,200));
  assert.equal((await view(f.viewer)).items[0]?.rolledUpEstimate,12);
  await response(await f.request(f.admin,'/issues/' + child.key + '/security','PUT',{levelId:level.id}),204);
  const visible = (await view(f.viewer)).items;
  assert.deepEqual(visible.map(({id,start,end,rolledUpEstimate}) => [id,start,end,rolledUpEstimate]),[[epic.id,null,null,null]]);
  assert.deepEqual((await response<Page<PlanDependency>>(await f.request(f.viewer,url + '/dependencies'),200)).items,[]);
  assert.equal((await response<PlanWorkSummary>(await f.request(f.viewer,url + '/summary'),200)).total,1);
  assert.equal((await response<PlanWorkSummary>(await f.request(f.admin,url + '/summary'),200)).total,2);
  assert.equal((await view(f.admin)).items[0]?.rolledUpEstimate,12);
});

test('Plans infers schedule from accessible sprints and releases and masks private board dates in summaries', async t => {
  const f = await issueFixture(t);
  const filter = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Приватный график ночных рейсов',q:'project = SHIP',
  }),201);
  const board = await response<Board>(await f.request(f.admin,'/projects/' + f.main.id + '/boards','POST',{
    name:'График закрытых рейсов',kind:'scrum',filterId:filter.id,
  }),201);
  const makeIssue = async (title: string) =>
    response<Issue>(await f.request(f.admin,f.list,'POST',{title}),201);
  const confidential = await makeIssue('Сменить маршрут ночного рейса');
  const launch = await makeIssue('Подготовить выпуск складского терминала');
  const publicSprint = await makeIssue('Разметить ворота для приезжающих машин');
  const {rows:sprints} = await f.db.pool.query<{id:string;board_id:string}>(
    `INSERT INTO board_sprints(project_id,board_id,name,start_date,end_date)
     SELECT project_id,id,'Зимняя поставка','2029-01-15','2029-01-24' FROM boards WHERE project_id=$1
     RETURNING id,board_id`,[f.main.id],
  );
  const privateId = sprints.find(({board_id}) => board_id === board.id)!.id;
  await f.db.pool.query(
    'UPDATE issues SET board_sprint_id=$2 WHERE id=$1',[confidential.id,privateId],
  );
  await f.db.pool.query(
    'UPDATE issues SET board_sprint_id=$2 WHERE id=$1',[publicSprint.id,sprints.find(({id}) => id !== privateId)!.id],
  );
  await f.db.pool.query(
    `WITH release AS (
       INSERT INTO release_versions(project_id,name,start_date,release_date,position)
       VALUES($1,'Обновлённый терминал','2029-01-16','2029-01-30',1) RETURNING id
     )
     INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
     SELECT $1,$2,'fixVersions',id FROM release`,[f.main.id,launch.id],
  );
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Ввод терминала и доставка',access:'authenticated',sources:[{kind:'project',id:f.main.id}],
  }),201);
  await response(await f.request(f.admin,'/issues/' + confidential.key + '/links','POST',{
    targetKey:launch.key,type:'blocks',
  }),201);
  const url = planPath(plan.id);
  const viewer = await response<Page<PlanWorkItem>>(await f.request(f.viewer,url + '/items'),200);
  assert.deepEqual(viewer.items.map(({sprintId,start,end}) => [sprintId,start,end]),[
    [null,null,null],[null,'2029-01-16','2029-01-30'],[sprints.find(({id}) => id !== privateId)!.id,'2029-01-15','2029-01-24'],
  ]);
  const readSummary = async (person: typeof f.viewer) =>
    response<{scheduled:number;dependencyConflicts:number}>(await f.request(person,url + '/summary'),200);
  assert.equal((await readSummary(f.viewer)).scheduled,2);
  assert.equal((await readSummary(f.viewer)).dependencyConflicts,0);
  assert.equal((await readSummary(f.admin)).scheduled,3);
  assert.equal((await readSummary(f.admin)).dependencyConflicts,1);
});
