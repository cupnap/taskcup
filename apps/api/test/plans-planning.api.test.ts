import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Board,Issue,Plan,PlanCapacity,PlanPlanning} from '@taskcup/shared';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

test('capacity, people and cross-project releases use a versioned plan and current visibility', async t => {
  const f = await issueFixture(t);
  const other = await f.project('STORAGE');
  const {rows: [primary,secondary]} = await f.db.pool.query<{id:string}>(
    `INSERT INTO release_versions(project_id,name,position) VALUES($1,'Холодная цепь',1),($2,'Пакет склада',1) RETURNING id`,
    [f.main.id,other.id],
  );
  const plan = await response<{id:string}>(await f.request(f.admin, '/plans', 'POST', {
    name:'Квартал грузовой платформы', access:'authenticated',
    sources:[{kind:'project',id:f.main.id},{kind:'project',id:other.id}],
    shares:[{kind:'user',id:f.member.id,role:'editor'}],
  }),201);
  const path = '/plans/' + plan.id + '/planning';
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Проверить охлаждение перед выездом'}),201);
  const team = {id:randomUUID(),name:'Холодная логистика',teamId:null,boardId:null,unit:'hours',capacity:120,members:3,
    iterationDays:14,issueIds:[issue.id]};
  const iteration = {id:randomUUID(),teamId:team.id,sprintId:null,name:'Февраль 1',start:'2028-02-07',end:'2028-02-20',capacity:110};
  const allocation = {id:randomUUID(),iterationId:iteration.id,personId:f.member.id,kind:'leave',issueId:null,unit:'days',amount:3};
  const release = {id:randomUUID(),name:'Общая поставка',start:iteration.start,end:'2028-03-01',versionIds:[primary!.id,secondary!.id]};
  const resource = {version:1,teams:[team],iterations:[iteration],allocations:[allocation],releases:[release]};
  const saved = await response<typeof resource>(await f.request(f.admin,path,'PUT',resource),200);
  assert.equal(saved.version,2);
  assert.deepEqual(saved.teams,[team]);
  assert.deepEqual(saved.iterations,[iteration]);
  assert.deepEqual(saved.allocations,[allocation]);
  assert.deepEqual(saved.releases,[release]);
  const get = async (actor: IssueTestUser) => response<PlanPlanning>(await f.request(actor,path),200);
  const shared = await get(f.member);
  assert.deepEqual(shared.releases[0]?.versionIds,[primary!.id]);
  assert.deepEqual(shared.teams[0]?.issueIds,[issue.id]);
  assert.deepEqual(shared.versions?.map(({projectKey}) => projectKey),['SHIP']);
  const outside = await get(f.outsider);
  assert.deepEqual(outside.releases,[{...release,versionIds:[]}]);
  assert.deepEqual(outside.teams[0]?.issueIds,[]);
  const capacity = await response<PlanCapacity>(await f.request(f.admin,'/plans/' + plan.id + '/capacity'),200);
  assert.equal(capacity.iterations[0]?.allocated,24);
  assert.deepEqual(capacity.iterations[0]?.people,[{personId:f.member.id,allocated:24,available:110/3}]);
  await rejected(await f.request(f.member,path,'PUT',{...resource,version:2}),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,path,'PUT',resource),409,'CONFLICT');
  await rejected(await f.request(f.admin,path,'PUT',{...resource,version:2,iterations:[{...iteration,start:'2028-02-30'}]}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,path,'PUT',{...resource,version:2,iterations:[{...iteration,teamId:randomUUID()}]}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,path,'PUT',{...resource,version:2,releases:[{...release,versionIds:[randomUUID()]}]}),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,path,'PUT',{...resource,version:2,teams:[{...team,issueIds:[randomUUID()]}]}),404,'NOT_FOUND');
  const change = (name:string) => f.request(f.admin,path,'PUT',{...resource,version:2,teams:[{...team,name}]});
  const race = await Promise.all([change('Первая смена'),change('Вторая смена')]);
  assert.deepEqual(race.map(({status}) => status).sort(),[200,409]);
  assert.equal((await get(f.admin)).version,3);
});

test('saving visible planning preserves hidden teams, iterations, allocations and issue assignments', async t => {
  const f = await issueFixture(t);
  const vault = await f.project('VAULT');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  const vaultBoard = await response<Board>(await f.request(f.admin,'/projects/' + vault.id + '/boards','POST',{name:'Сейфовая доска',kind:'scrum'}),201);
  const sprint = await response<{id:string}>(await f.request(f.admin,'/boards/' + vaultBoard.id + '/sprints','POST',{
    name:'Закрытый рейс',startDate:'2029-04-30',endDate:'2029-05-11',
  }),201);
  const secret = await response<Issue>(await f.request(f.admin,'/projects/' + vault.id + '/issues','POST',{title:'Секретная перевозка',extensions:{storyPoints:3}}),201);
  const plan = await response<Plan>(await f.request(f.member,'/plans','POST',{
    name:'Причал и сейф',sources:[{kind:'project',id:f.main.id},{kind:'project',id:vault.id},{kind:'board',id:vaultBoard.id}],
  }),201);
  const path = '/plans/' + plan.id + '/planning';
  const hiddenTeam = {id:randomUUID(),name:'Команда сейфа',teamId:null,boardId:vaultBoard.id,unit:'points',capacity:10,members:2,
    iterationDays:14,issueIds:[]};
  const shownTeam = {id:randomUUID(),name:'Причальная бригада',teamId:null,boardId:null,unit:'points',capacity:10,members:2,
    iterationDays:14,issueIds:[secret.id]};
  const hiddenIteration = {id:randomUUID(),teamId:hiddenTeam.id,sprintId:sprint.id,name:'Закрытый рейс',
    start:'2029-04-30',end:'2029-05-11',capacity:null};
  const hiddenAllocation = {id:randomUUID(),iterationId:hiddenIteration.id,personId:f.member.id,
    kind:'leave',issueId:null,unit:'hours',amount:3};
  const release = {id:randomUUID(),name:'Общий выпуск',start:null,end:null,versionIds:[],issueIds:[secret.id]};
  await response(await f.request(f.member,path,'PUT',{
    version:plan.version,teams:[hiddenTeam,shownTeam],iterations:[hiddenIteration],allocations:[hiddenAllocation],releases:[release],
  }),200);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[vault.id,f.member.id]);
  const seen = await response<PlanPlanning>(
    await f.request(f.member,path),200);
  assert.deepEqual(seen.teams,[{...shownTeam,issueIds:[]}]);
  assert.deepEqual(seen.iterations,[]);
  assert.deepEqual(seen.allocations,[]);
  assert.deepEqual(seen.releases,[{...release,issueIds:[]}]);
  const iteration = {id:randomUUID(),teamId:shownTeam.id,sprintId:null,name:'Май',start:'2029-04-30',end:'2029-05-11',capacity:null};
  const saved = await response<PlanPlanning>(await f.request(f.member,path,'PUT',{
    version:seen.version,teams:seen.teams.map(team => ({...team,capacity:12})),
    iterations:[iteration],allocations:[],releases:seen.releases,
  }),200);
  assert.deepEqual(saved.teams,[{...shownTeam,issueIds:[],capacity:12}]);
  assert.deepEqual(saved.iterations,[iteration]);
  assert.deepEqual(saved.allocations,[]);
  assert.deepEqual(saved.releases,[{...release,issueIds:[]}]);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  const after = await response<PlanPlanning>(await f.request(f.member,path),200);
  assert.deepEqual(after.teams.find(({id}) => id === hiddenTeam.id),hiddenTeam);
  assert.deepEqual(after.teams.find(({id}) => id === shownTeam.id),{...shownTeam,capacity:12});
  assert.deepEqual(after.iterations.find(({id}) => id === hiddenIteration.id),hiddenIteration);
  assert.deepEqual(after.allocations,[hiddenAllocation]);
  assert.deepEqual(after.releases,[release]);
});
