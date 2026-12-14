import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {test, type TestContext} from 'node:test';
import type {Dashboard, DashboardData, Issue, IssueHierarchySettings, TeamProfile} from '@taskcup/shared';
import {deliveries, subscribe, until, updateIssue, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';
import {issueFixture, rejected, response} from './issues-fixture';

type Option = Issue['type'] & {isDefault: boolean; catalogueId: string};

const hierarchy = '/admin/issue-hierarchy';
async function setup(t: TestContext) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const get = () => f.request(f.admin,hierarchy).then(r => response<IssueHierarchySettings>(r,200));
  const patch = (config: IssueHierarchySettings,levels: IssueHierarchySettings['levels']) => f.request(f.admin,hierarchy,'PATCH',{version:config.version,levels,confirm:true});
  const getOptions = (path: string) => f.request(f.admin,path).then(r => response<{types: Option[]}>(r,200));
  const add = (list: string,title: string,typeId: string,parentId?: string) => f.request(f.admin,list,'POST',{title,typeId,parentId}).then(r => response<Issue>(r,201));
  return {...f,get,patch,getOptions,add};
}

test('Configuration keeps the mandatory parent of every live subtask',async t => {
  const f = await setup(t);
  const {types} = await f.getOptions(f.options);
  const story = types.find(type => type.name === 'История')!;
  const subtask = types.find(type => type.subtask)!;
  const parent = await f.add(f.list,'Поставка договоров',story.id);
  const child = await f.add(f.list,'Подписание акта',subtask.id,parent.id);
  const settings = await f.get();
  const updated = await f.patch(settings,[
    ...settings.levels.map(l => ({...l,typeIds:l.typeIds.filter(id => id !== story.catalogueId)})),
    {level:2,name:'Инициатива',typeIds:[story.catalogueId]},
  ]);
  const {error} = await response<{error: {code: string; details: {total: number}}}>(updated, 409);
  assert.deepEqual({code: error.code, details: error.details}, {code:'HIERARCHY_REQUIRED_PARENTS', details:{total:1}});
  const result = await response<Issue>(await f.request(f.admin,'/issues/'+child.key),200);
  assert.equal(result.parentId,parent.id);
  assert.equal((await f.get()).version,settings.version);
});

test('Changing an issue type signals incompatible hidden children without identifying them',async t => {
  const f = await setup(t);
  const hidden = await f.project('CLOSED',f.outsider);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[hidden.id,f.admin.id]);
  const {types} = await f.getOptions(f.options);
  const story = types.find(type => type.name === 'История')!;
  const epic = types.find(type => type.epic)!;
  const initial = await f.get();
  await response(await f.patch(initial,[
    ...initial.levels.map(level => ({...level,typeIds:level.typeIds.filter(id => id !== story.catalogueId)})),
    {level:2,name:'Программа',typeIds:[story.catalogueId]},
  ]),200);
  const parent = await f.add(f.list,'Порядок приёма товарных накладных',story.id);
  const hiddenPath = '/projects/'+hidden.id;
  const hiddenEpic = (await f.getOptions(hiddenPath+'/issue-options')).types.find(type => type.epic)!;
  const child = await f.add(hiddenPath+'/issues','Закрытая проверка накладных',hiddenEpic.id,parent.id);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[hidden.id,f.admin.id]);
  await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
  await rejected(await f.request(f.admin,'/issues/'+child.key),404,'NOT_FOUND');
  const change = () => f.request(f.admin,'/issues/'+parent.key,'PATCH',{typeId:epic.id});
  const conflict = await response<{error: {code: string}}>(await change(),409);
  assert.equal(conflict.error.code,'ISSUE_HAS_INCOMPATIBLE_CHILDREN');
  assert.ok(!JSON.stringify(conflict).includes(child.key));
  assert.ok(!JSON.stringify(conflict).includes(child.id));
  await response(await f.request(f.outsider,'/issues/'+child.key,'PATCH',{parentId:null}),200);
  const changed = await response<Issue>(await change(),200);
  assert.equal(changed.typeId,epic.id);
});

test('Parent TQL matches the same cross-project child in search and webhook dispatch',async t => {
  withWebhookEnv(t);
  const f = await setup(t);
  const remote = await f.project('PILOT');
  const remotePath = '/projects/'+remote.id;
  const type = (await f.getOptions(remotePath+'/issue-options')).types.find(type => type.name === 'История')!;
  const settings = await f.get();
  await response(await f.patch(settings,[
    ...settings.levels.map(l => ({...l,typeIds:l.typeIds.filter(id => id !== type.catalogueId)})),
    {level:2,name:'Инициатива',typeIds:[type.catalogueId]},
  ]),200);
  const parent = await f.add(remotePath+'/issues','Транспортная программа',type.id);
  const childType = (await f.getOptions('/projects/'+f.main.id+'/issue-options')).types.find(t => t.epic)!;
  const child = await f.add(f.list,'Поставка документов',childType.id,parent.id);
  const filter = 'parent = '+parent.key;
  const search = await response<{count: number}>(await f.request(f.admin,'/query/search?'+new URLSearchParams({q:filter})),200);
  assert.equal(search.count,1);
  const receiver = await webhookReceiver(t,req => req.reply.writeHead(204).end());
  const hook = await subscribe(f,receiver.url+'/match',{tql:filter});
  const control = await subscribe(f,receiver.url+'/control',{});
  await updateIssue(f,child.key,{title:'Обновлённая поставка документов'});
  const final = async (id: string) => until(async () => (await deliveries(f,id)).find(r => ['skipped','delivered','failed'].includes(r.status)),'delivery not finalized',10000);
  const actual = await final(hook.id);
  const unfiltered = await final(control.id);
  t.diagnostic(JSON.stringify({search:search.count,filtered:actual.status,reason:actual.error_code,control:unfiltered.status,received:receiver.requests.map(r => r.path)}));
  assert.equal(unfiltered.status,'delivered');
  assert.equal(actual.status,'delivered');
});

test('Allowed level reordering, removal and cycle rejection retain consistent links',async t => {
  const f = await setup(t);
  const {types} = await f.getOptions('/projects/'+f.main.id+'/issue-options');
  const story = types.find(type => type.name === 'История')!;
  const other = types.find(type => !type.epic && !type.subtask && type.id !== story.id)!;
  const initial = await f.get();
  const levels = [...initial.levels.map(l => ({...l,typeIds:l.typeIds.filter(id => ![story.catalogueId,other.catalogueId].includes(id))})),
    {level:2,name:'Инициатива',typeIds:[story.catalogueId]}, {level:3,name:'Тема',typeIds:[other.catalogueId]}];
  await response(await f.patch(initial,levels),200);
  const theme = await f.add(f.list,'Программа',other.id);
  const initiative = await f.add(f.list,'Складские сервисы',story.id,theme.id);
  const result = await f.request(f.admin,'/issues/'+theme.key,'PATCH',{parentId:initiative.id});
  assert.equal(result.status,400);
  const reversed = levels.map(l => ({...l, level:l.level===2?3:l.level===3?2:l.level}));
  await response(await f.patch(await f.get(),reversed),200);
  await until(async () => (await f.get()).transfer?.state === 'completed' ? true : undefined,'reordering');
  const post = await response<Issue>(await f.request(f.admin,'/issues/'+initiative.key),200);
  assert.equal(post.parentId,null);
  assert.equal(post.type.hierarchyLevel,3);
  await response(await f.request(f.admin,'/issues/'+theme.key,'PATCH',{parentId:initiative.id}),200);
  await response(await f.patch(await f.get(),initial.levels),200);
  await until(async () => (await f.get()).levels.length === 3 ? true : undefined,'removal');
  const after = await response<Issue>(await f.request(f.admin,'/issues/'+theme.key),200);
  assert.equal(after.parentId,null);
  assert.equal(after.type.hierarchyLevel,0);
});

test('An invite-only team keeps a usable member after deactivation and leave', async t => {
  const f = await issueFixture(t);
  const team = await response<TeamProfile>(await f.request(f.member,'/teams','POST',{name:'Утренняя смена',membership:'invite'}),201);
  const path = '/teams/'+team.id+'/members/';
  await response(await f.request(f.member,path+f.viewer.id,'PUT'),200);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.viewer.id]);
  const result = await f.request(f.member,path+f.member.id,'DELETE');
  const profile = await response<TeamProfile>(await f.request(f.member,'/teams/'+team.id),200);
  t.diagnostic(JSON.stringify({leave:result.status,membership:profile.membership,members:profile.members.length,canManage:profile.canManage}));
  assert.equal(result.status,409,'the last active member of an invitation-only team should be retained');
});

test('A pending local type projection must not stall writes in another project', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const remote = await f.project('PILOT');
  const {types} = await response<{types: Option[]}>(await f.request(f.admin,f.options),200);
  const target = types.find(t => t.name==='История')!;
  const subtask = types.find(type => type.subtask)!;
  const parent = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Согласовать сводную накладную',typeId:target.id,
  }),201);
  const cfg = '/admin/issue-hierarchy';
  const current = await response<IssueHierarchySettings>(await f.request(f.admin,cfg),200);
  const levels = [...current.levels.map(l=>({...l,typeIds:l.typeIds.filter(id=>id!==target.catalogueId)})),
    {level:2,name:'Программа',typeIds:[target.catalogueId]}];
  const client = await f.db.pool.connect();
  let change: Promise<Response> | undefined;
  let create: Promise<Response> | undefined;
  let affected: Promise<Response> | undefined;
  let start = 0;
  let end = 0;
  try {
    await client.query('BEGIN');
    const held = await client.query('SELECT pg_backend_pid() AS pid,id FROM issue_types WHERE id=$1 FOR UPDATE',[target.id]);
    change = f.request(f.admin,cfg,'PATCH',{version:current.version,levels});
    const blocked = (pid:number) => f.db.pool.query(
      'SELECT pid,left(query,90) AS waiting FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))',[pid]);
    const waiter = await until(async () => (await blocked(held.rows[0].pid)).rows[0],'did not reach affected type');
    start=performance.now();
    create = f.request(f.admin,'/projects/'+remote.id+'/issues','POST',{title:'Отгрузка документов'}).then(r=>{end=performance.now();return r});
    affected = f.request(f.admin,f.list,'POST',{
      title:'Записать номер накладной',typeId:subtask.id,parentId:parent.id,
    });
    t.diagnostic(JSON.stringify({configuration:waiter.waiting}));
    await delay(650);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
  await response(await change!,200);
  await response(await create!,201);
  await rejected(await affected!,400,'INVALID_INPUT');
  t.diagnostic('unrelated create took '+Math.round(end-start)+' ms with a 650 ms delay on another project type row');
  assert.ok(end-start<300,'an unrelated issue creation should not queue behind the waiting hierarchy configuration');
});

test('Removing an initiative publishes one bulk change for its independent epics', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const remote = await f.project('PLAN');
  const cfg = '/admin/issue-hierarchy';
  const current = await response<IssueHierarchySettings>(await f.request(f.admin,cfg),200);
  const {types} = await response<{types: Option[]}>(await f.request(f.admin,'/projects/'+remote.id+'/issue-options'),200);
  const type = types.find(o=>o.name==='История')!;
  const levels = [...current.levels.map(l=>({...l,typeIds:l.typeIds.filter(id=>id!==type.catalogueId)})),{level:2,name:'Программа',typeIds:[type.catalogueId]}];
  await response(await f.request(f.admin,cfg,'PATCH',{version:current.version,levels}),200);
  const parent = await response<Issue>(await f.request(f.admin,'/projects/'+remote.id+'/issues','POST',{title:'Региональный склад',typeId:type.id}),201);
  const {types:local} = await response<{types: Option[]}>(await f.request(f.admin,f.options),200);
  const epic = local.find(o=>o.epic)!;
  const children: Issue[] = [];
  for (let n=0;n<24;n++) {
    children.push(await response<Issue>(await f.request(f.admin,f.list,'POST',{
      title:'Обновление склада '+n,typeId:epic.id,parentId:parent.id,
    }),201));
  }
  const held = await f.db.pool.connect();
  let deletion: Promise<Response> | undefined;
  try {
    await held.query('BEGIN');
    await held.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE',[children[0]!.id]);
    deletion = f.request(f.admin,'/issues/'+parent.key,'DELETE');
    const accepted = await Promise.race([deletion, delay(1000).then(() => undefined)]);
    assert.ok(accepted,'deleting a parent must not wait for the transfer to lock its children');
    await response(accepted,204);
    await rejected(await f.request(f.admin,f.list,'POST',{
      title:'Нельзя создать новую связь с удалённым родителем',typeId:epic.id,parentId:parent.id,
    }),404,'NOT_FOUND');
    await rejected(await f.request(f.admin,'/issues/'+parent.key,'DELETE'),404,'NOT_FOUND');
    const child = await response<Issue>(await f.request(f.admin,'/issues/'+children[0]!.key),200);
    assert.equal(child.parentId,null);
    const job = await until(async () => (await f.db.pool.query<{state: string; total: number; processed: number}>(
      "SELECT state,total,processed FROM issue_parent_removals WHERE event#>>'{payload,issueId}'=$1 AND attempts>0",[parent.id],
    )).rows[0],'the worker should retry a locked child');
    assert.deepEqual(job,{state:'running',total:24,processed:0});
  } finally {
    await held.query('ROLLBACK');
    held.release();
    await deletion;
  }
  const result = await until(async () => (await f.db.pool.query<{events: number; transactions: number}>(`
    SELECT count(*)::int AS events,count(DISTINCT writer_xid)::int AS transactions
    FROM outbox_events WHERE writer_xid=(SELECT writer_xid FROM outbox_events
      WHERE type='issue.deleted' AND payload->>'issueId'=$1)
    HAVING count(*)>0`,[parent.id])).rows[0],'the transfer should publish its completion event');
  t.diagnostic(JSON.stringify(result));
  assert.deepEqual(result,{events:1,transactions:1});
  const {rows: [verified]} = await f.db.pool.query(
    `SELECT (
       SELECT count(*)::int FROM issue_history WHERE field='parentId' AND old_value=to_jsonb($1::uuid) AND new_value='null'
     ) AS histories,(SELECT count(*)::int FROM issues WHERE parent_id=$1 AND deleted_at IS NULL) AS remaining,
     (SELECT count(*)::int FROM outbox_events WHERE type='issue.updated' AND (payload->'fields') ? 'parentId') AS updates`,[parent.id]);
  assert.deepEqual(verified,{histories:24,remaining:0,updates:0});
});

test('Deleting a team keeps its stored query executable in a report',async t => {
  const f = await issueFixture(t);
  const team = await response<TeamProfile>(await f.request(f.member,'/teams','POST',{name:'Аналитики маршрутов'}),201);
  await response(await f.request(f.member,f.list,'POST',{title:'Пересмотреть нормы',extensions:{team:team.id}}),201);
  const q = 'Team = "'+team.id+'"';
  const filter = await response<{id: string}>(await f.request(f.member,'/query/filters','POST',{name:'Смена',q}),201);
  const dash = await response<Dashboard>(await f.request(f.member,'/dashboards','POST',{name:'Отчёт смены',widgets:[
    {id:randomUUID(),kind:'results',column:0,source:{kind:'filter',id:filter.id},fields:['key','title']},
  ]}),201);
  const run = async () => (await response<DashboardData>(await f.request(f.member,'/dashboards/'+dash.id+'/data'),200)).widgets[0]!;
  const before = await run();
  assert.equal(before.total,1);
  await response(await f.request(f.member,'/teams/'+team.id,'DELETE'),204);
  const after = await run();
  const direct = await f.request(f.member,'/query/search?'+new URLSearchParams({q,filterId:filter.id}));
  t.diagnostic(JSON.stringify({before:before.total,after:after.total,error:after.error?.code,direct:direct.status}));
  assert.equal(after.error,undefined,'a saved Team query should remain executable after archive');
  assert.equal(after.total,1);
  assert.equal(direct.status,200);
});

test('Hierarchy queries select all descendants for a reader with access to every level',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {types}=await response<{types: Option[]}>(await f.request(f.admin,f.options),200);
  const config='/admin/issue-hierarchy';
  const {version,levels}=await response<IssueHierarchySettings>(await f.request(f.admin,config),200);
  const story=types.find(x=>x.name==='История')!;
  await response(await f.request(f.admin,config,'PATCH',{version,levels:[
    ...levels.map(l=>({...l,typeIds:l.typeIds.filter(id=>id!==story.catalogueId)})),
    {level:2,name:'Программа',typeIds:[story.catalogueId]}]}),200);
  const add=(name: string,typeId: string,parentId?: string)=>f.request(f.admin,f.list,'POST',{title:name,typeId,parentId}).then(r=>response<Issue>(r,201));
  const root=await add('Программа перевозок',story.id);
  const epic=await add('Контроль рейсов',types.find(x=>x.epic)!.id,root.id);
  await add('Утвердить расписание',types.find(x=>x.isDefault)!.id,epic.id);
  const search=(q: string)=>f.request(f.admin,'/query/search?'+new URLSearchParams({q}));
  const direct=await response<{count: number}>(await search('parent = '+root.key),200);
  assert.equal(direct.count,1);
  for(const q of ['issue IN portfolioChildIssuesOf("'+root.key+'")','issue IN portfolioChildworkitemsOf("'+root.key+'")']){
    const r=await search(q);
    const body=await r.json();
    t.diagnostic(JSON.stringify({q,status:r.status,count:body.count,code:body.error?.code}));
    assert.equal(r.status,200,JSON.stringify(body));
    assert.equal(body.count,2);
  }
});
