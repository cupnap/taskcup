import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Board, Issue, IssueOptions, Plan, PlanCapacity, PlanPlanning, PlanPlanningInput} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {planPlanningInputSchema, planPlanningSchema} from '@taskcup/shared';

type F = Awaited<ReturnType<typeof issueFixture>>;
const issue = async (f:F, projectId:string, title:string, extra:Record<string,unknown> = {}) =>
  response<Issue>(await f.request(f.admin,'/projects/' + projectId + '/issues','POST',{title,...extra}),201);
const board = async (f:F, projectId:string, name:string) =>
  response<Board>(await f.request(f.admin,'/projects/' + projectId + '/boards','POST',{name,kind:'scrum'}),201);
const sprint = async (f:F, boardId:string, name:string, startDate:string, endDate:string) =>
  response<{id:string}>(await f.request(f.admin,'/boards/' + boardId + '/sprints','POST',{name,startDate,endDate}),201);

const emptyPlanning = {teams:[],iterations:[],allocations:[],releases:[]};
const planningTeam = (boardId:string|null = null) => ({
  id:randomUUID(),name:'Причальная бригада',teamId:null,boardId,unit:'points',capacity:20,members:2,iterationDays:14,issueIds:[],
});
const planningIteration = (teamId:string,sprintId:string|null = null) => ({
  id:randomUUID(),teamId,sprintId,name:'Майская смена',start:'2029-05-07',end:'2029-05-18',capacity:null,
});
const planningPlan = async (f:F,sources:Plan['sources'],actor = f.admin) => {
  const {id,version} = await response<Plan>(await f.request(actor,'/plans','POST',{name:'График причала',sources}),201);
  const path = '/plans/' + id + '/planning';
  return {id,version,
    get:async () => response<PlanPlanning>(await f.request(actor,path),200),
    put:(input:unknown) => f.request(actor,path,'PUT',input),
    save:async (input:unknown) => response<PlanPlanning>(await f.request(actor,path,'PUT',input),200),
  };
};

function planningInput({canManage: _canManage, people: _people, versions: _versions, ...input}:PlanPlanning) {
  return input;
}

test('planning edits across changes in visibility preserve every row outside the explicit removal', async t => {
  const f = await issueFixture(t);
  const vault = await f.project('VAULT');
  const grant = () => f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  const revoke = () => f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[vault.id,f.member.id]);
  await grant();
  const dock = await board(f,vault.id,'Закрытая погрузка');
  const dates = {startDate:'2029-05-07',endDate:'2029-05-18'};
  const shift = await sprint(f,dock.id,'Майская смена',dates.startDate,dates.endDate);
  const sprintPath = '/boards/' + dock.id + '/sprints/' + shift.id;
  const options = await response<IssueOptions>(await f.request(f.admin,'/projects/' + vault.id + '/issue-options'),200);
  const work = await issue(f,vault.id,'Эпик майской погрузки',{typeId:options.types.find(({epic}) => epic)!.id});
  const team = {...planningTeam(dock.id),issueIds:[work.id]};
  const datedTeam = planningTeam();
  const iteration = {...planningIteration(team.id,shift.id),capacity:51};
  const dated = planningIteration(datedTeam.id);
  const epicLoad = {id:randomUUID(),iterationId:dated.id,personId:f.viewer.id,kind:'epic',issueId:work.id,unit:'hours',amount:3};
  const leave = {...epicLoad,id:randomUUID(),iterationId:iteration.id,kind:'leave',issueId:null};
  const release = {id:randomUUID(),name:'Доставка',start:null,end:null,versionIds:[],issueIds:[work.id]};
  const neighbor = {...release,id:randomUUID(),name:'Инвентаризация',issueIds:[]};
  const trash = async () => response(await f.request(f.admin,'/issues/' + work.key,'DELETE'),204);
  const restore = async () => response(await f.request(f.admin,'/issues/' + work.key + '/restore-trash','POST'),204);
  const clearDates = async () => response(await f.request(f.admin,sprintPath,'PATCH',{startDate:null,endDate:null}),200);
  const restoreDates = async () => response(await f.request(f.admin,sprintPath,'PATCH',dates),200);
  const active = (value:boolean) => f.db.pool.query('UPDATE users SET active=$1 WHERE id=$2',[value,f.viewer.id]);
  for (const [label,disable,enable,visible] of [
    ['trashed epic',trash,restore,[true,false,true,false,true]],
    ['undated sprint',clearDates,restoreDates,[true,true,false,true,false]],
    ['inactive person',() => active(false),() => active(true),[true,true,true,false,false]],
    ['unreadable project',revoke,grant,[false,false,false,false,false]],
    ['trash, dates and person',async () => {await trash(); await clearDates(); await active(false);},
      async () => {await restore(); await restoreDates(); await active(true);},[true,false,false,false,false]],
  ] as const) for (const restore of ['before opening','before save','after save'])
    for (const action of ['rename','remove']) await t.test([label,restore,action].join(' / '),async () => {
      const p = await planningPlan(f,[{kind:'project',id:f.main.id},{kind:'board',id:dock.id},{kind:'project',id:vault.id}],f.member);
      const initial = planningInput(await p.save({version:p.version,teams:[team,datedTeam],iterations:[iteration,dated],
        allocations:[epicLoad,leave],releases:[release,neighbor]}));
      await disable();
      if (restore === 'before opening') await enable();
      const form = planningInput(await p.get());
      const availability = (model:PlanPlanningInput) => [
        model.teams.some(row => row.id === team.id),
        model.teams.some(row => row.issueIds?.includes(work.id)) && model.releases.some(row => row.issueIds?.includes(work.id)),
        model.iterations.some(row => row.id === iteration.id),
        model.allocations.some(row => row.id === epicLoad.id),
        model.allocations.some(row => row.id === leave.id),
      ];
      assert.deepEqual(availability(form),restore === 'before opening' ? [true,true,true,true,true] : visible);
      const renamed = {...neighbor,name:'Инвентаризация склада'};
      if (restore === 'before save') await enable();
      try {
        if (action === 'rename')
          await p.save({...form,releases:form.releases.map(row => row.id === neighbor.id ? renamed : row)});
        else {
          const removeTeam = form.teams.some(row => row.id === team.id);
          await p.save({...emptyPlanning,version:form.version,removed:{teams:removeTeam ? [team.id] : [],releases:[release.id]}});
        }
      } finally {
        if (restore === 'after save') await enable();
      }
      const restored = planningInput(await p.get());
      const sorted = <T extends {id:string}>(rows:T[]) => [...rows].sort((a,b) => a.id.localeCompare(b.id));
      const teamRemoved = action === 'remove' && form.teams.some(row => row.id === team.id);
      assert.deepEqual(sorted(restored.teams),sorted(initial.teams.filter(row => !teamRemoved || row.id !== team.id)));
      assert.deepEqual(sorted(restored.iterations),sorted(initial.iterations.filter(row => !teamRemoved || row.id !== iteration.id)));
      assert.deepEqual(sorted(restored.allocations),sorted(initial.allocations.filter(row => !teamRemoved || row.iterationId !== iteration.id)));
      assert.deepEqual(sorted(restored.releases),sorted(action === 'remove' ? [neighbor] : [release,renamed]));
    });
});

test('restoring the board before its assigned project preserves the whole team', async t => {
  const f = await issueFixture(t);
  const dock = await f.project('DOCK');
  const vault = await f.project('VAULT');
  const grant = (id:string) => f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[id,f.member.id]);
  await grant(dock.id);
  await grant(vault.id);
  const owned = await board(f,dock.id,'Диспетчерская');
  const work = await issue(f,vault.id,'Приёмка на закрытом складе');
  const team = {...planningTeam(owned.id),issueIds:[work.id]};
  const release = {id:randomUUID(),name:'Доставка',start:null,end:null,versionIds:[]};
  const p = await planningPlan(f,[{kind:'project',id:f.main.id},{kind:'board',id:owned.id},{kind:'project',id:vault.id}],f.member);
  await p.save({...emptyPlanning,version:p.version,teams:[team],releases:[release]});
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=ANY($1::uuid[]) AND user_id=$2',[[dock.id,vault.id],f.member.id]);
  const form = planningInput(await p.get());
  assert.deepEqual(form.teams,[]);
  assert.equal((await p.put({...form,releases:[release],removed:{releases:[release.id]}})).status,400);
  const remove = (teamId:string) => p.put({...form,removed:{teams:[teamId]}});
  const hidden = await remove(team.id);
  const absent = await remove(randomUUID());
  assert.equal(hidden.status,404);
  assert.equal(absent.status,404);
  assert.deepEqual(await hidden.json(),await absent.json());
  await grant(dock.id);
  assert.deepEqual((await p.get()).teams,[{...team,issueIds:[]}]);
  const renamed = {...release,name:'Доставка на причал'};
  await p.save({...form,releases:[renamed]});
  await grant(vault.id);
  const complete = await p.get();
  assert.deepEqual(complete.teams,[team]);
  assert.deepEqual(complete.releases,[renamed]);
});

test('losing board access after opening a form cannot delete its team', async t => {
  const f = await issueFixture(t);
  const dock = await f.project('DOCK');
  const grant = () => f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[dock.id,f.member.id]);
  await grant();
  const owned = await board(f,dock.id,'Диспетчерская');
  const team = planningTeam(owned.id);
  const release = {id:randomUUID(),name:'Доставка',start:null,end:null,versionIds:[]};
  const p = await planningPlan(f,[{kind:'project',id:f.main.id},{kind:'board',id:owned.id}],f.member);
  const opened = await p.save({...emptyPlanning,version:p.version,teams:[team],releases:[release]});
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[dock.id,f.member.id]);
  const edit = {...emptyPlanning,version:opened.version};
  const renamed = {...release,name:'Доставка на причал'};
  assert.equal((await p.put({...edit,removed:{teams:[team.id]}})).status,404);
  assert.deepEqual((await p.save({...edit,releases:[renamed]})).teams,[]);
  await grant();
  const complete = await p.get();
  assert.deepEqual(complete.teams,[team]);
  assert.deepEqual(complete.releases,[renamed]);
});

test('only named links and allocations are removed from a planning resource', async t => {
  const f = await issueFixture(t);
  const vault = await f.project('VAULT');
  const grant = () => f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  await grant();
  const work = await issue(f,f.main.id,'Грузовая ведомость');
  const secret = await issue(f,vault.id,'Закрытая ведомость');
  const {rows:[local,other]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO release_versions(project_id,name,position) VALUES($1,'Рабочая',1),($2,'Складская',1) RETURNING id",
    [f.main.id,vault.id]);
  const team = {...planningTeam(),issueIds:[work.id,secret.id]};
  const release = {id:randomUUID(),name:'Доставка',start:null,end:null,versionIds:[local!.id,other!.id],issueIds:team.issueIds};
  const iteration = planningIteration(team.id);
  const leave = {id:randomUUID(),iterationId:iteration.id,personId:f.member.id,kind:'leave',issueId:null,unit:'hours',amount:3};
  const p = await planningPlan(f,[{kind:'project',id:f.main.id},{kind:'project',id:vault.id}],f.member);
  await p.save({version:p.version,teams:[team],iterations:[iteration],allocations:[leave],releases:[release]});
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[vault.id,f.member.id]);
  const form = planningInput(await p.get());
  assert.deepEqual(form.releases,[{...release,issueIds:[work.id],versionIds:[local!.id]}]);
  const edit = {...emptyPlanning,version:form.version};
  const tryRemove = (id:string) => p.put({...edit,removed:{releaseVersions:[{parentId:release.id,ids:[id]}]}});
  const hidden = await tryRemove(other!.id);
  const missing = await tryRemove(randomUUID());
  assert.equal(hidden.status,404);
  assert.equal(missing.status,404);
  assert.deepEqual(await hidden.json(),await missing.json());
  assert.equal((await tryRemove('плохой идентификатор')).status,400);
  await grant();
  const saved = await p.save({...edit,removed:{
    allocations:[leave.id],teamIssues:[{parentId:team.id,ids:[work.id]}],
    releaseIssues:[{parentId:release.id,ids:[work.id]}],releaseVersions:[{parentId:release.id,ids:[local!.id]}],
  }});
  assert.deepEqual(saved.teams,[{...team,issueIds:[secret.id]}]);
  assert.deepEqual(saved.releases,[{...release,issueIds:[secret.id],versionIds:[other!.id]}]);
  assert.deepEqual(saved.allocations,[]);
  assert.deepEqual(saved.iterations,[iteration]);
  assert.deepEqual(await p.get(),saved);

  await response(await f.request(f.admin,'/issues/' + secret.key,'DELETE'),204);
  await response(await f.request(f.admin,'/issues/' + secret.key + '/purge-trash','POST',{confirm:true}),204);
  await p.save({...emptyPlanning,version:saved.version});
  const {rows:[stored]} = await f.db.pool.query<{snapshot:PlanPlanningInput}>(
    'SELECT snapshot FROM plan_planning_resources WHERE plan_id=$1',[p.id]);
  assert.deepEqual(stored!.snapshot.teams,[{...team,issueIds:[]}]);
  assert.deepEqual(stored!.snapshot.releases,[{...release,issueIds:[],versionIds:[other!.id]}]);
  assert.deepEqual(stored!.snapshot.iterations,[iteration]);
});

test('deleting visible planning parents has identical results with and without hidden assignments', async t => {
  const f = await issueFixture(t);
  const vault = await f.project('VAULT');
  const grant = () => f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  await grant();
  const work = await issue(f,vault.id,'Накладная особого хранения');
  const team = planningTeam();
  const release = {id:randomUUID(),name:'Майский выпуск',start:null,end:null,versionIds:[],issueIds:[]};
  const plans = [];
  for (const issueIds of [[],[work.id]]) {
    const p = await planningPlan(f,[{kind:'project',id:f.main.id},{kind:'project',id:vault.id}],f.member);
    await p.save({...emptyPlanning,version:p.version,teams:[{...team,issueIds}],releases:[{...release,issueIds}]});
    plans.push(p);
  }
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[vault.id,f.member.id]);
  const first = await plans[0]!.get();
  assert.deepEqual(await plans[1]!.get(),first);
  const writes = [];
  const reads = [];
  for (const p of plans) {
    writes.push(await p.save({...emptyPlanning,version:first.version,removed:{teams:[team.id],releases:[release.id]}}));
    reads.push(await p.get());
  }
  await grant();
  const restored = [];
  for (const p of plans) restored.push(await p.get());
  const empty = {...emptyPlanning,version:first.version+1,canManage:true,people:[],versions:[]};
  assert.deepEqual({writes,reads,restored},{writes:[empty,empty],reads:[empty,empty],restored:[empty,empty]});
});

test('undated sprint releases the date range and team', async t => {
  const f = await issueFixture(t);
  const dock = await board(f,f.main.id,'Грузовой причал');
  const team = planningTeam(dock.id);
  const old = await sprint(f,dock.id,'Спринт без даты','2029-05-07','2029-05-18');
  const p = await planningPlan(f,[{kind:'board',id:dock.id}]);
  const initial = await p.save({...emptyPlanning,version:p.version,teams:[team],iterations:[planningIteration(team.id,old.id)]});
  await response(await f.request(f.admin,'/boards/' + dock.id + '/sprints/' + old.id,'PATCH',{startDate:null,endDate:null}),200);
  assert.deepEqual((await p.get()).iterations,[]);
  const next = await sprint(f,dock.id,'Новая смена','2029-05-07','2029-05-18');
  const replacement = planningIteration(team.id,next.id);
  const saved = await p.save({...emptyPlanning,version:initial.version,teams:[team],iterations:[replacement]});
  assert.deepEqual(saved.iterations,[{...replacement,name:'Новая смена'}]);
  await response(await f.request(f.admin,'/boards/' + dock.id + '/sprints/' + old.id,'PATCH',{
    startDate:replacement.start,endDate:replacement.end,
  }),200);
  const restored = await p.get();
  assert.equal(restored.iterations.length,2);
  const renamed = await p.save({...planningInput(restored),teams:[{...team,name:'Складская бригада'}]});
  assert.deepEqual(renamed.iterations,restored.iterations);
  const overlap = planningIteration(team.id);
  assert.equal((await p.put({...planningInput(renamed),iterations:[...renamed.iterations,overlap]})).status,400);
  assert.deepEqual((await p.save({...emptyPlanning,version:renamed.version,removed:{teams:[team.id]}})).teams,[]);
});

test('deactivated assignee allocation releases its iteration and team', async t => {
  const f = await issueFixture(t);
  const p = await planningPlan(f,[{kind:'project',id:f.main.id}]);
  const team = planningTeam();
  const iteration = planningIteration(team.id);
  const allocation = {id:randomUUID(),iterationId:iteration.id,personId:f.member.id,kind:'leave',issueId:null,unit:'hours',amount:3};
  const initial = await p.save({...emptyPlanning,version:p.version,teams:[team],iterations:[iteration],allocations:[allocation]});
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.member.id]);
  const before = await p.get();
  assert.deepEqual(before.allocations,[]);
  assert.deepEqual(before.iterations,[iteration]);
  const kept = await p.save({...emptyPlanning,version:initial.version,teams:[team],iterations:[iteration]});
  await f.db.pool.query('UPDATE users SET active=true WHERE id=$1',[f.member.id]);
  assert.deepEqual((await p.get()).allocations,[allocation]);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.member.id]);
  const deleted = await p.save({...emptyPlanning,version:kept.version,teams:[team],removed:{iterations:[iteration.id]}});
  assert.deepEqual(deleted.iterations,[]);
  const replacement = {...planningIteration(team.id),start:'2029-05-09',end:'2029-05-20'};
  const saved = await p.save({...emptyPlanning,version:deleted.version,teams:[team],iterations:[replacement]});
  assert.deepEqual(saved.iterations,[replacement]);
  assert.deepEqual((await p.save({...emptyPlanning,version:saved.version,removed:{teams:[team.id]}})).teams,[]);
  await f.db.pool.query('UPDATE users SET active=true WHERE id=$1',[f.member.id]);
  assert.deepEqual((await p.get()).allocations,[]);
});

test('replacing a visible iteration gives the same result with a hidden epic allocation', async t => {
  const f = await issueFixture(t);
  const vault = await f.project('VAULT');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  const options = await response<IssueOptions>(await f.request(f.admin,'/projects/' + vault.id + '/issue-options'),200);
  const epic = await issue(f,vault.id,'Секретный эпик',{typeId:options.types.find(({epic}) => epic)!.id});
  const p = await planningPlan(f,[{kind:'project',id:f.main.id},{kind:'project',id:vault.id}],f.member);
  const team = planningTeam();
  const iteration = planningIteration(team.id);
  const input = {...emptyPlanning,teams:[team],iterations:[iteration]};
  const allocation = {id:randomUUID(),iterationId:iteration.id,personId:f.member.id,kind:'epic',issueId:epic.id,unit:'hours',amount:3};
  const initial = await p.save({...input,version:p.version,allocations:[allocation]});
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[vault.id,f.member.id]);
  assert.deepEqual((await p.get()).allocations,[]);
  const kept = await p.save({...input,version:initial.version});
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  assert.deepEqual((await p.get()).allocations,[allocation]);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[vault.id,f.member.id]);
  const replacement = {...planningIteration(team.id),start:'2029-05-09',end:'2029-05-20'};
  const replaced = await p.save({...input,version:kept.version,iterations:[replacement],removed:{iterations:[iteration.id]}});
  assert.deepEqual(replaced.iterations,[replacement]);
  assert.deepEqual(replaced.allocations,[]);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  assert.deepEqual((await p.get()).allocations,[]);
});

test('deleted issue assignments no longer hold a team or release', async t => {
  const f = await issueFixture(t);
  const p = await planningPlan(f,[{kind:'project',id:f.main.id}]);
  const work = await issue(f,f.main.id,'Погрузка у причала');
  const team = {...planningTeam(),issueIds:[work.id]};
  const release = {id:randomUUID(),name:'Майский выпуск',start:null,end:null,issueIds:[work.id],versionIds:[]};
  const initial = await p.save({...emptyPlanning,version:p.version,teams:[team],releases:[release]});
  assert.equal((await f.request(f.admin,'/issues/' + work.key,'DELETE')).status,204);
  const removed = await p.save({...emptyPlanning,version:initial.version,removed:{teams:[team.id],releases:[release.id]}});
  assert.deepEqual(removed.teams,[]);
  assert.deepEqual(removed.releases,[]);
});

test('hidden teams do not count toward the visible planning limit', async t => {
  const f = await issueFixture(t);
  const vault = await f.project('VAULT');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  const dock = await board(f,vault.id,'Сейфовая доска');
  const hidden = [planningTeam(dock.id),planningTeam(dock.id)];
  const p = await planningPlan(f,[{kind:'project',id:f.main.id},{kind:'board',id:dock.id}],f.member);
  const initial = await p.save({...emptyPlanning,version:p.version,teams:hidden});
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[vault.id,f.member.id]);
  assert.deepEqual((await p.get()).teams,[]);
  const teams = Array.from({length:100},(_, index) => ({...planningTeam(),name:'Бригада № ' + (index + 1)}));
  assert.deepEqual((await p.save({...emptyPlanning,version:initial.version,teams})).teams,teams);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  const restored = planPlanningSchema.parse(await p.get());
  assert.equal(restored.teams.length,102);
  for (const team of hidden) assert.deepEqual(restored.teams.find(({id}) => id === team.id),team);
  const renamed = {...hidden[0]!,name:'Сменная бригада'};
  const rename = {...planningInput(restored),teams:restored.teams.map(team => team.id === renamed.id ? renamed : team)};
  const changed = await p.save(rename);
  assert.ok(planPlanningInputSchema.safeParse(rename).success,'the web form accepts all 102 teams');
  assert.deepEqual(changed.teams.find(({id}) => id === renamed.id),renamed);
  const remove = {...planningInput(changed),teams:changed.teams.filter(({id}) => id !== hidden[1]!.id),removed:{teams:[hidden[1]!.id]}};
  const reduced = await p.save(remove);
  assert.ok(planPlanningInputSchema.safeParse(remove).success,'the web form accepts deletion down to 101 teams');
  assert.deepEqual(reduced.teams,remove.teams);
  assert.equal((await p.put({...planningInput(reduced),teams:[...reduced.teams,planningTeam()]})).status,400);
});
test('deleted sprint releases its planning dates and no longer holds the team', async t => {
  const f = await issueFixture(t);
  const shipBoard = await board(f,f.main.id,'Причальная доска');
  const doomed = await sprint(f,shipBoard.id,'Спринт 7','2029-05-07','2029-05-18');
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Причал',sources:[{kind:'project',id:f.main.id},{kind:'board',id:shipBoard.id}],
  }),201);
  const path = '/plans/' + plan.id + '/planning';
  const team = {id:randomUUID(),name:'Причальная бригада',teamId:null,boardId:shipBoard.id,unit:'points',capacity:20,members:2,
    iterationDays:14,issueIds:[]};
  const old = {id:randomUUID(),teamId:team.id,sprintId:doomed.id,name:'Спринт 7',start:'2029-05-07',end:'2029-05-18',capacity:null};
  const leave = {id:randomUUID(),iterationId:old.id,personId:f.member.id,kind:'leave',issueId:null,unit:'hours',amount:3};
  await response(await f.request(f.admin,path,'PUT',{version:plan.version,teams:[team],iterations:[old],allocations:[leave],releases:[]}),200);
  const deletion = await f.request(f.admin,'/boards/' + shipBoard.id + '/sprints/' + doomed.id,'DELETE');
  assert.equal(deletion.status,204);
  const seen = await response<PlanPlanning>(await f.request(f.admin,path),200);
  assert.deepEqual(seen.iterations,[]);
  assert.deepEqual(seen.allocations,[]);
  assert.deepEqual(seen.teams,[team]);
  const next = await sprint(f,shipBoard.id,'Спринт 8','2029-05-07','2029-05-18');
  const replacement = {id:randomUUID(),teamId:team.id,sprintId:next.id,name:'Спринт 8',start:'2029-05-07',end:'2029-05-18',capacity:null};
  const sprintSave = await response<PlanPlanning>(await f.request(f.admin,path,'PUT',{
    version:seen.version,teams:seen.teams,iterations:[replacement],allocations:[],releases:[],
  }),200);
  assert.deepEqual(sprintSave.iterations,[replacement]);
  assert.deepEqual(sprintSave.allocations,[]);
  assert.equal((await f.request(f.admin,'/boards/' + shipBoard.id + '/sprints/' + next.id,'DELETE')).status,204);
  const dated = {id:randomUUID(),teamId:team.id,sprintId:null,name:'Май',start:'2029-05-10',end:'2029-05-20',capacity:null};
  const datedSave = await response<PlanPlanning>(await f.request(f.admin,path,'PUT',{
    version:sprintSave.version,teams:seen.teams,iterations:[dated],allocations:[],releases:[],
  }),200);
  assert.deepEqual(datedSave.iterations,[dated]);
  const finalSprint = await sprint(f,shipBoard.id,'Спринт 9',dated.start,dated.end);
  const beforeRemoval = await response<PlanPlanning>(await f.request(f.admin,path,'PUT',{
    version:datedSave.version,teams:seen.teams,iterations:[{...dated,sprintId:finalSprint.id}],allocations:[],releases:[],
  }),200);
  assert.equal((await f.request(f.admin,'/boards/' + shipBoard.id + '/sprints/' + finalSprint.id,'DELETE')).status,204);
  const removed = await response<PlanPlanning>(await f.request(f.admin,path,'PUT',{
    version:beforeRemoval.version,teams:[],iterations:[],allocations:[],releases:[],removed:{teams:[team.id]},
  }),200);
  assert.deepEqual(removed.teams,[]);
  const {rows:[stored]} = await f.db.pool.query('SELECT snapshot FROM plan_planning_resources WHERE plan_id=$1',[plan.id]);
  assert.deepEqual(stored?.snapshot,{teams:[],iterations:[],allocations:[],releases:[]});
});

test('assigning visible work has the same result with or without a hidden prior team', async t => {
  const f = await issueFixture(t);
  const vault = await f.project('VAULT');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  const vaultBoard = await board(f,vault.id,'Сейфовая доска');
  const held = await issue(f,f.main.id,'Погрузка у причала',{extensions:{storyPoints:3}});
  const free = await issue(f,f.main.id,'Разгрузка у причала',{extensions:{storyPoints:2}});
  const vaultWork = await issue(f,vault.id,'Сверить пропуска охраны');
  const plan = await response<Plan>(await f.request(f.member,'/plans','POST',{
    name:'Причал и сейф',sources:[{kind:'project',id:f.main.id},{kind:'project',id:vault.id},{kind:'board',id:vaultBoard.id}],
  }),201);
  const path = '/plans/' + plan.id + '/planning';
  const hiddenTeam = {id:randomUUID(),name:'Команда сейфа',teamId:null,boardId:vaultBoard.id,unit:'points',capacity:10,members:2,
    iterationDays:14,issueIds:[held.id,vaultWork.id]};
  const shownTeam = {id:randomUUID(),name:'Причальная бригада',teamId:null,boardId:null,unit:'points',capacity:10,members:2,
    iterationDays:14,issueIds:[]};
  await response(await f.request(f.member,path,'PUT',{
    version:plan.version,teams:[hiddenTeam,shownTeam],iterations:[],allocations:[],releases:[],
  }),200);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[vault.id,f.member.id]);
  const seen = await response<PlanPlanning>(await f.request(f.member,path),200);
  assert.deepEqual(seen.teams,[shownTeam]);
  const control = await response<PlanPlanning>(await f.request(f.member,path,'PUT',{
    version:seen.version,teams:[{...seen.teams[0]!,issueIds:[free.id]}],iterations:[],allocations:[],releases:[],
  }),200);
  assert.deepEqual(control.teams,[{...shownTeam,issueIds:[free.id]}]);
  const attempt = await response<PlanPlanning>(await f.request(f.member,path,'PUT',{
    version:control.version,teams:[{...shownTeam,issueIds:[free.id,held.id]}],iterations:[],allocations:[],releases:[],
  }),200);
  assert.deepEqual(attempt.teams,[{...shownTeam,issueIds:[free.id,held.id]}]);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  const restored = await response<PlanPlanning>(await f.request(f.member,path),200);
  assert.deepEqual(restored.teams.find(({id}) => id === hiddenTeam.id),{...hiddenTeam,issueIds:[vaultWork.id]});
  assert.deepEqual(restored.teams.find(({id}) => id === shownTeam.id),attempt.teams[0]);
});

test('capacity counts story-level work in date iterations and sprint totals', async t => {
  const f = await issueFixture(t);
  const options = await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const epicType = options.types.find(({epic}) => epic)!;
  const dates = {start:'2029-05-08',end:'2029-05-09'};
  const epic = await issue(f,f.main.id,'Подготовка терминала',{typeId:epicType.id,extensions:{storyPoints:8,targetDates:dates}});
  const story = await issue(f,f.main.id,'Пропуск для бригады',{parentId:epic.id,extensions:{storyPoints:5,targetDates:dates}});
  const shipBoard = await board(f,f.main.id,'Причальная доска');
  const active = await sprint(f,shipBoard.id,'Спринт 7','2029-05-07','2029-05-18');
  const epic2 = await issue(f,f.main.id,'Эпик без спринта',{typeId:epicType.id,extensions:{targetDates:{start:'2029-05-01',end:'2029-05-10'}}});
  const story2 = await issue(f,f.main.id,'История в спринте',{parentId:epic2.id,extensions:{storyPoints:3}});
  await f.db.pool.query('UPDATE issues SET board_sprint_id=$1 WHERE id=$2',[active.id,story2.id]);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Терминал',sources:[{kind:'project',id:f.main.id},{kind:'board',id:shipBoard.id}],
  }),201);
  const kanban = {id:randomUUID(),name:'Канбан',teamId:null,boardId:null,unit:'points',capacity:40,members:2,iterationDays:14,
    issueIds:[epic.id,story.id]};
  const scrum = {id:randomUUID(),name:'Скрам',teamId:null,boardId:shipBoard.id,unit:'points',capacity:40,members:2,iterationDays:14,
    issueIds:[epic2.id,story2.id]};
  const iterations = [
    {id:randomUUID(),teamId:kanban.id,sprintId:null,name:'Май',start:'2029-05-07',end:'2029-05-18',capacity:null},
    {id:randomUUID(),teamId:scrum.id,sprintId:active.id,name:'Спринт 7',start:'2029-05-07',end:'2029-05-18',capacity:null},
  ];
  await response(await f.request(f.admin,'/plans/' + plan.id + '/planning','PUT',{
    version:plan.version,teams:[kanban,scrum],iterations,allocations:[],releases:[],
  }),200);
  const capacity = await response<PlanCapacity>(await f.request(f.admin,'/plans/' + plan.id + '/capacity'),200);
  const kanbanLoad = capacity.iterations.find(({teamId}) => teamId === kanban.id);
  const scrumLoad = capacity.iterations.find(({teamId}) => teamId === scrum.id);
  assert.ok(kanbanLoad && scrumLoad);
  assert.equal(scrumLoad.planned,3);
  assert.equal(kanbanLoad.planned,5,'epic estimate counted on top of its story');
  assert.equal(scrumLoad.unassignedIssues,0,'epic counted as unassigned sprint work');
});

test('the same visible removals leave identical projections with and without hidden links', async t => {
  const f = await issueFixture(t);
  const vault = await f.project('VAULT');
  const grant = () => f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  await grant();
  const options = await response<IssueOptions>(await f.request(f.admin,'/projects/' + vault.id + '/issue-options'),200);
  const epic = await issue(f,vault.id,'Закрытый эпик хранилища',{typeId:options.types.find(({epic}) => epic)!.id});
  const work = await issue(f,f.main.id,'Погрузка у причала');
  const {rows:[local,secret]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO release_versions(project_id,name,position) VALUES($1,'Местная версия',1),($2,'Внутренний выпуск',1) RETURNING id",
    [f.main.id,vault.id]);
  const team = planningTeam();
  const iteration = planningIteration(team.id);
  const leave = {id:randomUUID(),iterationId:iteration.id,personId:f.member.id,kind:'leave',issueId:null,unit:'hours',amount:3};
  const epicAllocation = {...leave,id:randomUUID(),kind:'epic',issueId:epic.id};
  const release = {id:randomUUID(),name:'Доставка в декабре',start:null,end:null,versionIds:[local!.id],issueIds:[work.id]};
  const plans = [];
  for (const hidden of [false,true]) {
    const p = await planningPlan(f,[{kind:'project',id:f.main.id},{kind:'project',id:vault.id}],f.member);
    await p.save({version:p.version,iterations:[iteration],
      teams:[{...team,issueIds:hidden ? [work.id,epic.id] : [work.id]}],
      allocations:hidden ? [leave,epicAllocation] : [leave],
      releases:[hidden ? {...release,versionIds:[local!.id,secret!.id],issueIds:[work.id,epic.id]} : release]});
    plans.push(p);
  }
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[vault.id,f.member.id]);
  const before = [await plans[0]!.get(),await plans[1]!.get()];
  assert.deepEqual(before[1],before[0]);
  assert.deepEqual(before[0]!.releases,[release]);
  const removal = {...emptyPlanning,version:before[0]!.version,removed:{
    teamIssues:[{parentId:team.id,ids:[work.id]}],allocations:[leave.id],
    releaseIssues:[{parentId:release.id,ids:[work.id]}],releaseVersions:[{parentId:release.id,ids:[local!.id]}],
  }};
  const writes = [];
  const reads = [];
  for (const p of plans) {
    writes.push(await p.save(removal));
    reads.push(await p.get());
  }
  assert.deepEqual(writes[1],writes[0],'one visible edit gives one visible projection');
  assert.deepEqual(reads,writes);
  assert.deepEqual(writes[0]!.releases,[{...release,versionIds:[],issueIds:[]}]);
  assert.deepEqual(writes[0]!.teams,[{...team,issueIds:[]}]);
  assert.deepEqual(writes[0]!.iterations,[iteration]);
  assert.deepEqual(writes[0]!.allocations,[]);
  await grant();
  const restored = [await plans[0]!.get(),await plans[1]!.get()];
  assert.deepEqual(restored[0]!.releases,[{...release,versionIds:[],issueIds:[]}]);
  assert.deepEqual(restored[1]!.releases,[{...release,versionIds:[secret!.id],issueIds:[epic.id]}]);
  assert.deepEqual(restored[1]!.teams,[{...team,issueIds:[epic.id]}]);
  assert.deepEqual(restored[1]!.iterations,[iteration]);
  assert.deepEqual(restored[1]!.allocations,[epicAllocation]);
});

test('a team deleted before its undated sprint returns stays deleted', async t => {
  const f = await issueFixture(t);
  const dock = await board(f,f.main.id,'Грузовой причал');
  const team = planningTeam(dock.id);
  const old = await sprint(f,dock.id,'Спринт без даты','2029-05-07','2029-05-18');
  const p = await planningPlan(f,[{kind:'board',id:dock.id}]);
  const initial = await p.save({...emptyPlanning,version:p.version,teams:[team],iterations:[planningIteration(team.id,old.id)]});
  await response(await f.request(f.admin,'/boards/' + dock.id + '/sprints/' + old.id,'PATCH',{startDate:null,endDate:null}),200);
  assert.deepEqual((await p.get()).iterations,[]);
  const next = await sprint(f,dock.id,'Новая смена','2029-05-07','2029-05-18');
  const replacement = planningIteration(team.id,next.id);
  const saved = await p.save({...emptyPlanning,version:initial.version,teams:[team],iterations:[replacement]});
  assert.deepEqual(saved.iterations,[{...replacement,name:'Новая смена'}]);
  const removed = await p.save({...emptyPlanning,version:saved.version,removed:{teams:[team.id]}});
  assert.deepEqual(removed.teams,[]);
  await response(await f.request(f.admin,'/boards/' + dock.id + '/sprints/' + old.id,'PATCH',{
    startDate:replacement.start,endDate:replacement.end,
  }),200);
  assert.deepEqual(await p.get(),removed);
  const {rows:[stored]} = await f.db.pool.query('SELECT snapshot FROM plan_planning_resources WHERE plan_id=$1',[p.id]);
  assert.deepEqual(stored?.snapshot,emptyPlanning);
});

test('one PUT renames one release and removes another after a project returns to an old form', async t => {
  const f = await issueFixture(t);
  const vault = await f.project('VAULT');
  const grant = () => f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')",[vault.id,f.member.id]);
  await grant();
  const work = await issue(f,vault.id,'Разгрузить секцию хранилища');
  const team = {...planningTeam(),issueIds:[work.id]};
  const iteration = planningIteration(team.id);
  const leave = {id:randomUUID(),iterationId:iteration.id,personId:f.member.id,kind:'leave',issueId:null,unit:'hours',amount:3};
  const edited = {id:randomUUID(),name:'Доставка',start:null,end:null,versionIds:[],issueIds:[work.id]};
  const removed = {...edited,id:randomUUID(),name:'Вывоз со склада'};
  const keep = {...edited,id:randomUUID(),name:'Приёмка на складе'};
  const p = await planningPlan(f,[{kind:'project',id:f.main.id},{kind:'project',id:vault.id}],f.member);
  await p.save({version:p.version,teams:[team],iterations:[iteration],allocations:[leave],releases:[edited,removed,keep]});
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[vault.id,f.member.id]);
  const open = await p.get();
  assert.deepEqual(open.teams,[{...team,issueIds:[]}]);
  assert.deepEqual(open.releases,[edited,removed,keep].map(row => ({...row,issueIds:[]})));
  await grant();
  const legacy = await p.save({...emptyPlanning,version:open.version});
  assert.deepEqual(legacy.releases,[edited,removed,keep]);
  assert.deepEqual(legacy.teams,[team]);
  assert.deepEqual(legacy.allocations,[leave]);
  assert.deepEqual(legacy.iterations,[iteration]);
  assert.equal((await p.put({...emptyPlanning,version:open.version,removed:{releases:[removed.id]}})).status,409);
  assert.deepEqual(await p.get(),legacy);
  const renamed = {...edited,name:'Доставка на причал № 2'};
  const saved = await p.save({...emptyPlanning,version:legacy.version,releases:[{...renamed,issueIds:[]}],removed:{releases:[removed.id]}});
  assert.deepEqual(saved.releases,[renamed,keep]);
  assert.deepEqual(saved.teams,[team]);
  assert.deepEqual(saved.iterations,[iteration]);
  assert.deepEqual(saved.allocations,[leave]);
  assert.deepEqual(await p.get(),saved);
});
