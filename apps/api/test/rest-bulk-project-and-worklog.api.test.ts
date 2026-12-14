import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture, rejected, response} from './issues-fixture';

const v3 = '/../rest/api/3';

test('REST bulk uses the durable bulk task and its per-item receipts', async t => {
  const f = await issueFixture(t);
  const {issues} = await response<{issues:{key:string}[]}>(await f.request(f.member,v3+'/issue/bulk','POST',{
    issueUpdates:[{fields:{project:{key:'SHIP'},summary:'Приёмка партии'}}],
  }),201);
  assert.equal(issues.length,1);
  const {rows:[row]} = await f.db.pool.query<{count:number}>(
    "SELECT count(*)::int AS count FROM outbox_events WHERE type='bulk.completed'",
  );
  assert.equal(row?.count,1);
});

test('Jira project search accepts shallow startAt with totals and rejects a deep jump', async t => {
  const f = await issueFixture(t);
  await f.project('YARD');
  const path = v3 + '/project/search?maxResults=1';
  const first = await response<{startAt:number;total:number;values:{key:string}[]}>(
    await f.request(f.admin,path),200);
  const second = await response<{startAt:number;total:number;values:{key:string}[]}>(
    await f.request(f.admin,path+'&startAt=1'),200);
  assert.equal(first.startAt,0);
  assert.equal(second.startAt,1);
  assert.equal(first.total,second.total);
  assert.ok(first.total>=2);
  assert.notEqual(first.values[0]?.key,second.values[0]?.key);
  await rejected(await f.request(f.admin,path+'&startAt=10001'),400,'INVALID_INPUT');
});

test('REST issue and project IDs are decimal, stable and accepted alongside keys', async t => {
  const f = await issueFixture(t);
  const created = await response<{id:string;key:string}>(await f.request(f.member,v3+'/issue','POST',{
    fields:{project:{key:'SHIP'},summary:'Проверка маркировки'},
  }),201);
  const project = await response<{id:string}>(await f.request(f.member,v3+'/project/SHIP'),200);
  assert.match(created.id,/^[1-9][0-9]*$/);
  assert.match(project.id,/^[1-9][0-9]*$/);
  assert.deepEqual(await response(await f.request(f.member,v3+'/issue/'+created.id),200),
    await response(await f.request(f.member,v3+'/issue/'+created.key),200));
  assert.deepEqual(await response(await f.request(f.member,v3+'/project/'+project.id),200),
    await response(await f.request(f.member,v3+'/project/SHIP'),200));
  const another = await response<{id:string;key:string}>(await f.request(f.member,v3+'/issue','POST',{
    fields:{project:{id:project.id},summary:'Новая смена'},
  }),201);
  assert.notEqual(another.id,created.id);
  const hidden = await response(await f.request(f.outsider,v3+'/issue/'+created.id),404);
  assert.deepEqual(hidden,await response(await f.request(f.outsider,v3+'/issue/999999999'),404));
});

test('Jira issue update applies ordered add/remove to labels under the issue lock', async t => {
  const f = await issueFixture(t);
  const {key} = await response<{key:string}>(await f.request(f.member,f.list,'POST',{
    title:'Комплектация груза',labels:['срочно','склад'],
  }),201);
  const patch = {update:{labels:[{remove:'срочно'},{add:'проверено'},{add:'склад'}]}};
  await rejected(await f.request(f.viewer,v3+'/issue/'+key,'PUT',patch),403,'FORBIDDEN');
  await response(await f.request(f.member,v3+'/issue/'+key,'PUT',patch),204);
  const issue = await response<{fields:{labels:string[]}}>(await f.request(f.member,v3+'/issue/'+key),200);
  assert.deepEqual(issue.fields.labels,['склад','проверено']);
  await rejected(await f.request(f.member,v3+'/issue/'+key,'PUT',{update:{labels:[{add:42}]}}),400,'INVALID_INPUT');
});

test('Jira worklog sync feeds include only readable updates and deletions since the checkpoint', async t => {
  const f = await issueFixture(t);
  const {key} = await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Учёт приёмки'}),201);
  const issue = v3 + '/issue/' + key + '/worklog';
  const changes = async (path:string,actor=f.member) =>
    response<{values:{worklogId:number}[]}>(await f.request(actor,v3+path),200);
  assert.deepEqual((await changes('/worklog/updated?since=0')).values,[]);
  await rejected(await f.request(f.member,v3+'/worklog/updated?since=-1'),400,'INVALID_INPUT');
  const {id} = await response<{id:string}>(await f.request(f.member,issue,'POST',{
    started:'2026-11-28T10:00:00.000Z',timeSpentSeconds:1200,
  }),201);
  await f.db.pool.query("UPDATE worklog_entries SET updated_at=clock_timestamp()-interval '2 minutes' WHERE rest_id=$1",[id]);
  assert.deepEqual((await changes('/worklog/updated?since=0')).values.map(({worklogId})=>worklogId),[Number(id)]);
  assert.deepEqual((await changes('/worklog/updated?since=0',f.outsider)).values,[]);
  assert.equal((await response<unknown[]>(await f.request(f.member,v3+'/worklog/list','POST',{ids:[Number(id)]}),200)).length,1);
  await response(await f.request(f.member,issue+'/'+id,'DELETE'),204);
  await f.db.pool.query("UPDATE worklog_tombstones SET deleted_at=clock_timestamp()-interval '2 minutes' WHERE rest_id=$1",[id]);
  assert.deepEqual((await changes('/worklog/deleted?since=0')).values.map(({worklogId})=>worklogId),[Number(id)]);
  assert.deepEqual((await changes('/worklog/deleted?since=0',f.outsider)).values,[]);
  assert.deepEqual((await changes('/worklog/updated?since=0')).values,[]);
});

test('Jira project details provide the project metadata extension contract', async t => {
  const f = await issueFixture(t);
  const project = await response<{projectCategory?:unknown;avatarUrls?:unknown}>(await f.request(f.member,v3+'/project/SHIP'),200);
  assert.equal(project.projectCategory,null);
  assert.deepEqual(project.avatarUrls,{});
});

test('Jira search and activity pages agree between cursor and startAt while hiding restricted rows', async t => {
  const f = await issueFixture(t);
  const titles = ['Вагон с запасными частями','Вагон после ремонта','Вагон закрытой комиссии'];
  const issues = [];
  for (const title of titles) {
    issues.push(await response<{key:string}>(await f.request(f.member,f.list,'POST',{title}),201));
  }
  const {id:level} = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Инспекция охраны',principals:['role:admin'],
  }),201);
  await response(await f.request(f.admin,'/issues/'+issues[2]!.key+'/security','PUT',{levelId:level}),204);
  const search = v3+'/search?'+new URLSearchParams({jql:'project = SHIP ORDER BY key ASC',maxResults:'1',fields:'summary'});
  const first = await response<{startAt:number;total:number;nextPageToken:string}>(await f.request(f.viewer,search),200);
  assert.equal(first.total,2);
  const next = await response<{startAt:number;total:number;issues:{fields:{summary:string}}[]}>(await f.request(
    f.viewer,search+'&nextPageToken='+first.nextPageToken),200);
  assert.equal(next.startAt,1);
  assert.deepEqual(next,await response(await f.request(f.viewer,search+'&startAt=1'),200));
  assert.deepEqual(next.issues.map(issue=>issue.fields.summary),[titles[1]]);
  await rejected(await f.request(f.member,search+'&nextPageToken='+first.nextPageToken),400,'INVALID_INPUT');
  await rejected(await f.request(f.viewer,search+'&startAt=2&nextPageToken='+first.nextPageToken),400,'INVALID_INPUT');

  for (const resource of ['comment','worklog'] as const) {
    const route:string = v3+'/issue/'+issues[0]!.key+'/'+resource;
    for (const [index,visibility] of [undefined,{type:'role',identifier:'member'},undefined].entries()) {
      const item = resource==='comment' ? {body:'Сверка пломбы '+index} : {started:'2026-11-28T10:00:00.000Z',timeSpentSeconds:index+60};
      await response(await f.request(f.member,route,'POST',{...item,visibility}),201);
    }
    const first:{startAt:number;total:number;nextCursor:string} = await response(await f.request(f.viewer,route+'?maxResults=1'),200);
    assert.equal(first.total,2);
    assert.equal(first.startAt,0);
    const next = await response<{startAt:number;total:number}>(await f.request(f.viewer,route+'?maxResults=1&startAt=1'),200);
    assert.equal(next.startAt,1);
    assert.deepEqual(next,await response(await f.request(f.viewer,route+'?maxResults=1&cursor='+first.nextCursor),200));
  }
});

test('Jira issue updates keep concurrent collection additions and roll back a forbidden linked issue', async t => {
  const f = await issueFixture(t);
  const {key} = await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Акт инвентаризации'}),201);
  const {key:peer} = await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Список упаковки'}),201);
  const privateProject = await f.project('CAGE');
  const {key:secret} = await response<{key:string}>(await f.request(f.admin,'/projects/'+privateProject.id+'/issues','POST',{title:'Закрытый контейнер'}),201);
  const route = v3+'/issue/'+key;
  const edits = await Promise.all(['смена','хрупкое'].map(label=>f.request(f.member,route,'PUT',{update:{labels:[{add:label}]}})));
  for (const result of edits) await response(result,204);
  await rejected(await f.request(f.member,route,'PUT',{update:{
    labels:[{add:'не сохраняется'}],issuelinks:[{add:{type:{name:'Blocks'},outwardIssue:{key:secret}}}],
  }}),404,'NOT_FOUND');
  await response(await f.request(f.member,route,'PUT',{update:{
    labels:[{edit:{from:'смена',to:'ночная смена'}}],issuelinks:[{add:{type:{name:'Blocks'},outwardIssue:{key:peer}}}],
  }}),204);
  const result = await response<{fields:{labels:string[]}}>(await f.request(f.member,route),200);
  assert.deepEqual(result.fields.labels.sort(),['ночная смена','хрупкое'].sort());
  const links = await response<{items:{issue:{key:string}}[]}>(await f.request(f.member,'/issues/'+key+'/links'),200);
  assert.deepEqual(links.items.map(link=>link.issue.key),[peer]);
  const publicLinks = await response<{fields:{issuelinks:{id:string;outwardIssue:{key:string}}[]}}>(
    await f.request(f.member,route+'?fields=issuelinks'),200);
  const link = publicLinks.fields.issuelinks[0]!;
  assert.equal(link.outwardIssue.key,peer);
  assert.match(link.id,/^[1-9][0-9]*$/);
  await response(await f.request(f.member,route,'PUT',{update:{issuelinks:[{remove:{id:link.id}}]}}),204);
  const after = await response<{fields:{issuelinks:unknown[]}}>(await f.request(f.member,route+'?fields=issuelinks'),200);
  assert.deepEqual(after.fields.issuelinks,[]);
});

test('Jira user search pages active directory entries with a cursor and protects the directory', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query("UPDATE directory_global_grants SET all_users=false WHERE action='permission-directory.people.browse'");
  const route = v3+'/user/search?maxResults=1';
  await rejected(await f.request(f.member,route),403,'FORBIDDEN');
  const first = await f.request(f.admin,route);
  const token = first.headers.get('x-next-page-token');
  const one = await response<{accountId:string;displayName:string}[]>(first,200);
  assert.equal(one.length,1);
  assert.ok(token);
  const two = await response<{accountId:string}[]>(await f.request(f.admin,route+'&startAt=1'),200);
  assert.equal(two.length,1);
  assert.notEqual(one[0]?.accountId,two[0]?.accountId);
  assert.deepEqual(two,await response(await f.request(f.admin,route+'&nextPageToken='+token),200));
  assert.deepEqual(two,await response(await f.request(f.admin,v3+'/users/search?maxResults=1&startAt=1'),200));
  await rejected(await f.request(f.admin,route+'&startAt=9999'),400,'INVALID_INPUT');
});

test('Jira component and version edit operations use project-scoped numeric IDs', async t => {
  const f = await issueFixture(t);
  const {id,key} = await response<{id:string;key:string}>(await f.request(f.member,v3+'/issue','POST',{
    fields:{project:{key:'SHIP'},summary:'Комплектующие для крана'},
  }),201);
  const component = async (name:string,project='SHIP') => response<{id:string}>(await f.request(f.admin,v3+'/component','POST',{project,name}),201);
  const version = async (name:string) => response<{id:string}>(await f.request(f.admin,v3+'/version','POST',{project:'SHIP',name}),201);
  const first = await component('Грузовые захваты');
  const second = await component('Пульт управления');
  const oldVersion = await version('Отгрузка 2026.10');
  const newVersion = await version('Отгрузка 2026.11');
  await f.project('CAGE');
  const unrelated = await component('Закрытый отсек','CAGE');
  const route = v3+'/issue/'+id;
  await response(await f.request(f.member,route,'PUT',{update:{
    components:[{set:[{id:first.id}]},{add:{id:second.id}}],
    fixVersions:[{set:[{id:oldVersion.id}]},{edit:{from:{id:oldVersion.id},to:{id:newVersion.id}}}],
    versions:[{add:{id:oldVersion.id}},{remove:{id:oldVersion.id}}],
  }}),204);
  const loaded = await response<{key:string;fields:{components:{id:string}[];fixVersions:{id:string}[];versions:{id:string}[]}}>(
    await f.request(f.member,route),200);
  assert.equal(loaded.key,key);
  assert.deepEqual(loaded.fields.components.map(({id})=>id).sort(),[first.id,second.id].sort());
  assert.deepEqual(loaded.fields.fixVersions.map(({id})=>id),[newVersion.id]);
  assert.deepEqual(loaded.fields.versions ?? [],[]);
  const other = await response(await f.request(f.member,route,'PUT',{update:{components:[{remove:{id:unrelated.id}}]}}),404);
  const missing = await response(await f.request(f.member,route,'PUT',{update:{components:[{remove:{id:'999999999'}}]}}),404);
  assert.deepEqual(other,missing);
});

test('Jira worklog cursor walks updates tied at the same millisecond without sharing an audience', async t => {
  const f = await issueFixture(t);
  const {id} = await response<{id:string}>(await f.request(f.member,f.list,'POST',{title:'Приёмка смены'}),201);
  await f.db.pool.query(`INSERT INTO worklog_entries(issue_id,author_id,seconds,started_at,updated_at,restriction,comment)
    SELECT $1,$2,3600,'2026-11-28T10:00:00Z','2026-11-28T11:00:00.321Z',
      CASE WHEN n%1000=0 THEN 'role:member' END,'Запись журнала ' || n
    FROM generate_series(1,1003) n`,[id,f.member.id]);
  const feed = v3+'/worklog/updated?since=0';
  type Hit = {worklogId:number;updatedTime:number};
  const first = await response<{values:Hit[];lastPage:boolean;nextPage:string}>(await f.request(f.viewer,feed),200);
  assert.equal(first.values.length,1000);
  assert.equal(first.lastPage,false);
  assert.equal(new Set(first.values.map(entry=>entry.updatedTime)).size,1);
  const nextPage = new URL(first.nextPage);
  const next = '/..'+nextPage.pathname+nextPage.search;
  const last = await response<{values:Hit[];lastPage:boolean}>(await f.request(f.viewer,next),200);
  assert.equal(last.lastPage,true);
  assert.equal(last.values.length,2);
  assert.equal(new Set([...first.values,...last.values].map(entry=>entry.worklogId)).size,1002);
  await rejected(await f.request(f.member,next),400,'INVALID_INPUT');
});

test('Jira watcher updates enforce management rights and commit only the final watcher list', async t => {
  const f = await issueFixture(t);
  const {key} = await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Разрешение на разгрузку'}),201);
  const route = v3+'/issue/'+key;
  const edit = {update:{watchers:[{set:[]},{add:{accountId:f.member.id}},{edit:{from:f.member.id,to:f.viewer.id}}]}};
  await rejected(await f.request(f.member,route,'PUT',edit),403,'FORBIDDEN');
  await response(await f.request(f.admin,route,'PUT',edit),204);
  const watchers = await response<{watchCount:number;watchers:{accountId:string}[]}>(await f.request(f.admin,route+'/watchers'),200);
  assert.equal(watchers.watchCount,1);
  assert.deepEqual(watchers.watchers.map(({accountId})=>accountId),[f.viewer.id]);
  await rejected(await f.request(f.admin,route,'PUT',{update:{watchers:[{add:{accountId:f.outsider.id}}]}}),404,'NOT_FOUND');
  await response(await f.request(f.admin,route,'PUT',{update:{watchers:[{remove:f.viewer.id}]}}),204);
  const empty = await response<{watchCount:number}>(await f.request(f.admin,route+'/watchers'),200);
  assert.equal(empty.watchCount,0);
});
