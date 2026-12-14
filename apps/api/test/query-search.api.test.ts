import assert from 'node:assert/strict';
import test from 'node:test';
import type {Issue} from '@taskcup/shared';
import {allowViewerAssignment,issueFixture,response} from './issues-fixture';
import {defaultIssueVisibility,registerIssueVisibility} from '../src/modules/issues';
import {registerQueryField} from '../src/modules/query/fields';

type Result = {items:{id:string;key:string;title:string;highlight:string|null}[];count:number;nextCursor:string|null};
test('query search, count, suggestions and CSV all respect the issue visibility policy', async t => {
  const f = await issueFixture(t);
  const make = async (path:string,title:string,label:string) => response<Issue>(await f.request(f.admin,path,'POST',{title,labels:[label]}),201);
  const first = await make(f.list,'Сверить накладные','общая');
  const hidden = await make(f.list,'Коммерческая тайна','скрытая');
  const p = await f.project('PRIVATE');
  await make('/projects/'+p.id+'/issues','Закрытый инцидент','чужая');
  const unregister = registerIssueVisibility((access,actor,deleted) => {
    const base = defaultIssueVisibility(access,actor,deleted);
    return {sql:'SELECT v.* FROM ('+base.sql+') v WHERE v.id<>$'+(base.values.length+1),values:[...base.values,hidden.id]};
  });
  t.after(unregister);
  const get = (path:string) => f.request(f.viewer,'/query/'+path);
  const all = await response<Result>(await get('search?q='),200);
  assert.deepEqual(all.items.map(i=>i.id),[first.id]);
  assert.equal(all.count,1);
  for (const q of ['project = PRIVATE','project = UNKNOWN','project = "PRIVATE"','project = "UNKNOWN"','key = SHIP-2','text ~ "тайна"']) {
    const page = await response<Result>(await get('search?'+new URLSearchParams({q})),200);
    assert.deepEqual(page,{items:[],count:0,nextCursor:null},q);
  }
  for (const [field,values] of [['labels',['общая']],['project',['SHIP']],['reporter',['Архивариус Декораций']]] as const) {
    assert.deepEqual((await response<{values:string[]}>(await get('suggestions?field='+field),200)).values,values);
  }
  const csv = await get('export?q=');
  assert.equal(csv.status,200);
  const body = await csv.text();
  assert.ok(body.includes(first.key));
  assert.ok(!body.includes(hidden.key) && !body.includes('PRIVATE'));
});

test('Quoted project names fall back from an unreadable key and prefer an accessible key', async t => {
  const f = await issueFixture(t);
  const hidden = await f.project('DEPOT');
  await f.db.pool.query("UPDATE projects SET name='Depot' WHERE id=$1",[f.main.id]);
  const visibleIssue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Сверка на открытом складе'}),201);
  const otherIssue = await response<Issue>(await f.request(f.admin,'/projects/'+hidden.id+'/issues','POST',
    {title:'Сверка на закрытом складе'}),201);
  const path = '/query/search?' + new URLSearchParams({q:'project = "depot"'});
  const viewer = await response<Result>(await f.request(f.viewer,path),200);
  assert.deepEqual(viewer.items.map(({id}) => id),[visibleIssue.id]);
  const admin = await response<Result>(await f.request(f.admin,path),200);
  assert.deepEqual(admin.items.map(({id}) => id),[otherIssue.id]);
});

test('query pages use signed keysets with NULL ties, typed values and localized input errors', async t => {
  const f = await issueFixture(t);
  for (let n=0;n<5;n++) await response(await f.request(f.admin,f.list,'POST',{
    title:'Накладная №'+n,dueDate:n%2 ? null : '2026-12-13',
  }),201);
  const q = 'type = "Задача" AND simpleText ~ "ая №" ORDER BY due DESC, rank ASC';
  let cursor:string|null = null;
  const keys:string[] = [];
  do {
    const params = new URLSearchParams({q,limit:'2',...(cursor ? {cursor} : {})});
    const page:Result = await response(await f.request(f.viewer,'/query/search?'+params),200);
    assert.equal(page.count,5);
    keys.push(...page.items.map(i=>i.key));
    cursor = page.nextCursor;
  } while(cursor);
  assert.deepEqual(keys,['SHIP-1','SHIP-3','SHIP-5','SHIP-2','SHIP-4']);
  const simpleOrder = 'ORDER BY due DESC NULLS FIRST, rank DESC';
  const fromList = await response<Result>(await f.request(f.viewer,'/query/search?'+new URLSearchParams({q:simpleOrder})),200);
  assert.deepEqual(fromList.items.map(i=>i.key),['SHIP-4','SHIP-2','SHIP-5','SHIP-3','SHIP-1']);
  for (const q of ['status = "Не существует"','priority = "_"','type = "Лодка"','created = "вчера"','\0','labels IN ()']) {
    const body = await response<{error:{details:{line:number;column:number}}}>(await f.request(f.viewer,'/query/search?'+new URLSearchParams({q})),400);
    assert.equal(body.error.details.line,1);
    assert.ok(body.error.details.column>0);
  }
  for (const path of ['search?limit=0','search?cursor=bad','suggestions?field=missing','suggestions?field=labels&x=bad'])
    await response(await f.request(f.viewer,'/query/'+path),400);
  const blocked = await fetch(f.base+'/query/search');
  assert.equal(blocked.status,401);
  const empty = await response<Result>(await f.request(f.outsider,'/query/search'),200);
  assert.equal(empty.count,0);
});

test('catalogue-sorted pages enforce every required project list in a conjunction', async t => {
  const f = await issueFixture(t);
  const [north, west] = [await f.project('NORTH'), await f.project('WEST')];
  for (const [project, title] of [[f.main, 'Сверить накладную'], [north, 'Проверить контейнер'], [west, 'Оформить пропуск']] as const)
    await response(await f.request(f.admin,`/projects/${project.id}/issues`,'POST',{title}),201);
  const q = 'project IN (NORTH, SHIP) AND project IN (WEST, SHIP) ORDER BY priority DESC, due';
  for (const actor of [f.admin, f.viewer]) {
    const page = await response<Result>(await f.request(actor,'/query/search?'+new URLSearchParams({q})),200);
    assert.deepEqual([page.count, page.items.map(({key}) => key)], [1, ['SHIP-1']]);
  }
});

test('PostgreSQL cancels a slow TQL statement and the next request succeeds', async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.admin,f.list,'POST',{title:'Медленная выборка'}),201);
  const old = process.env.QUERY_TIMEOUT_MS;
  process.env.QUERY_TIMEOUT_MS = '120';
  t.after(()=>{ if (old === undefined) delete process.env.QUERY_TIMEOUT_MS; else process.env.QUERY_TIMEOUT_MS=old; });
  t.after(registerQueryField('delayedRank',{kind:'number',expression:'(SELECT 1 FROM pg_sleep(2))'}));
  const result = await response<{error:{code:string}}>(await f.request(f.viewer,'/query/search?q='+encodeURIComponent('delayedRank = 1')),422);
  assert.equal(result.error.code,'TQL_TIMEOUT');
  assert.equal((await response<Result>(await f.request(f.viewer,'/query/search'),200)).count,1);
});

test('editor metadata, group functions, registered fields and dates work against visible issues', async t => {
  const f = await issueFixture(t);
  await allowViewerAssignment(f.db);
  const group = (await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES ('Северная смена') RETURNING id")).rows[0]!;
  await f.db.pool.query('INSERT INTO permission_group_members VALUES ($1,$2),($1,$3)',[group.id,f.member.id,f.admin.id]);
  await response(await f.request(f.admin,f.list,'POST',{title:'Принять коробки',assigneeId:f.member.id}),201);
  await response(await f.request(f.admin,f.list,'POST',{title:'Оформить возврат',assigneeId:f.viewer.id}),201);
  t.after(registerQueryField('shipmentNo',{kind:'number',expression:'i.number'}));
  const metadata = await response<{fields:{name:string;operators:string[]}[];functions:string[]}>(await f.request(f.member,'/query/suggestions'),200);
  assert.ok(metadata.fields.find(field=>field.name === 'shipmentNo')?.operators.includes('>='));
  assert.ok(metadata.functions.includes('membersOf("")'));
  const query = async (q:string,who=f.member) => (await response<Result>(await f.request(who,'/query/search?'+new URLSearchParams({q})),200)).items.map(i=>i.key);
  const members = 'assignee IN membersOf("Северная смена")';
  assert.deepEqual(await query(members),['SHIP-1']);
  assert.deepEqual(await query(members,f.viewer),[]);
  assert.deepEqual(await query('assignee NOT IN (membersOf("Северная смена"))'),['SHIP-2']);
  assert.deepEqual(await query('shipmentNo >= 2 AND reporter = "Архивариус Декораций"'),['SHIP-2']);
  for (const period of ['Day','Week','Month'])
    assert.deepEqual(await query('created >= startOf'+period+'() AND created <= endOf'+period+'() ORDER BY rank'),['SHIP-1','SHIP-2']);
  assert.deepEqual(await query('created >= -2w AND updated <= now() ORDER BY rank'),['SHIP-1','SHIP-2']);
  const dateError = await response<{error:{details:{column:number}}}>(await f.request(f.viewer,'/query/search?'+new URLSearchParams({q:'assignee = "Нет такого пользователя"'})),400);
  assert.equal(dateError.error.details.column,12);
});

test('an authorized empty project can use its configured status before the first issue exists', async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE issue_statuses SET name='На приёмке' WHERE project_id=$1 AND is_default",[f.main.id]);
  const q = 'project = SHIP AND status = "На приёмке"';
  const url = '/query/search?'+new URLSearchParams({q});
  const page = await response<Result>(await f.request(f.viewer,url),200);
  assert.deepEqual(page,{items:[],nextCursor:null,count:0});
  const suggested = await response<{values:string[]}>(await f.request(f.viewer,'/query/suggestions?field=status'),200);
  assert.deepEqual(suggested.values,[]);
  await response(await f.request(f.outsider,url),400);
});

test('registered set functions receive the actor and reject calls on other fields', async t=>{
  const f = await issueFixture(t);
  await response(await f.request(f.admin,f.list,'POST',{title:'Задача планирования'}),201);
  const url = (field: string) => '/query/search?'+new URLSearchParams({q:field+' IN authoredHere()'});
  const error = await response<{error:{details:{reason:string}}}>(await f.request(f.viewer,url('project')),400);
  assert.equal(error.error.details.reason,'fieldFunction');
  t.after(registerQueryField('responsibility',{
    kind:'string',expression:'i.title',
    setFunctions:new Map([['authoredhere',(actor:()=>string) => 'i.author_id='+actor()+'::uuid']]),
  }));
  assert.equal((await response<Result>(await f.request(f.admin,url('responsibility')),200)).count,1);
  assert.equal((await response<Result>(await f.request(f.viewer,url('responsibility')),200)).count,0);
});

test('suggestion pages use the shared signed cursor for distinct visible labels', async t=>{
  const f = await issueFixture(t);
  for(const labels of [['склад','заказ'],['склад','доставка']])
    await response(await f.request(f.admin,f.list,'POST',{title:'Сверка отправлений',labels}),201);
  const path = '/query/suggestions?field=labels&limit=2';
  const first = await response<{values:string[];nextCursor:string|null}>(await f.request(f.viewer,path),200);
  assert.equal(first.values.length,2);
  assert.ok(first.nextCursor);
  const last = await response<{values:string[];nextCursor:string|null}>(await f.request(f.viewer,path+'&cursor='+first.nextCursor),200);
  assert.equal(last.nextCursor,null);
  assert.deepEqual([...first.values,...last.values].sort(),['доставка','заказ','склад'].sort());
  await response(await f.request(f.viewer,path+'&cursor=неверно'),400);
});

test('TQL keysets survive a change in page scan strategy', async t => {
  const f = await issueFixture(t);
  for (const title of ['Сверить документы склада', 'Проверить журнал ворот']) {
    await response(await f.request(f.admin, f.list, 'POST', {title}),201);
  }
  const q = 'project = SHIP AND resolved IS EMPTY';
  const page = (cursor?:string) => f.request(f.viewer, '/query/search?' + new URLSearchParams({
    q, limit:'1', ...(cursor && {cursor}),
  })).then(res => response<Result>(res,200));
  const first = await page();
  assert.equal(first.count,2);
  assert.ok(first.nextCursor);
  await f.db.pool.query('UPDATE issue_counters SET last_number=50000 WHERE project_id=$1',[f.main.id]);
  const second = await page(first.nextCursor);
  assert.equal(second.count,2);
  assert.equal(second.nextCursor,null);
  assert.equal(second.items.length,1);
  assert.notEqual(second.items[0]?.id,first.items[0]?.id);
});
