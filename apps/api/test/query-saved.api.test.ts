import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Issue, Page } from '@taskcup/shared';
import { registerQueryField, registerQueryFieldProvider } from '../src/modules/query/fields';
import { issueFixture, response } from './issues-fixture';

type Saved = {
  id:string; ownerId:string; name:string; q:string; share:{kind:string;id?:string}; favorite:boolean; subscribed:boolean;
};
const path = '/query/filters';
const baseFilter = {name:'Отправления «Север»',q:'project = SHIP'};
const empty = {kind:'private'};

test('saved filters open by ID and paginate only authorized shares, with per-user favorites and subscriptions', async t => {
  const f = await issueFixture(t);
  const owned = await response<Saved>(await f.request(f.admin,path,'POST',baseFilter),201);
  const url = path+'/'+owned.id;
  assert.deepEqual(owned,{...baseFilter,id:owned.id,ownerId:f.admin.id,share:empty,favorite:false,subscribed:false,columns:['key','title']});
  await response(await f.request(f.member,url),404);
  await response(await f.request(f.member,url,'PATCH',{favorite:true}),404);
  const group = (await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Дежурные диспетчеры') RETURNING id")).rows[0]!;
  await f.db.pool.query('INSERT INTO permission_group_members VALUES ($1,$2),($1,$3)',[group.id,f.admin.id,f.member.id]);
  const groups = await response<Page<{id:string;name:string}>>(await f.request(f.member,'/query/groups'),200);
  assert.deepEqual(groups.items,[{...group,name:'Дежурные диспетчеры'}]);
  assert.deepEqual((await response<Page<unknown>>(await f.request(f.outsider,'/query/groups'),200)).items,[]);
  for (const share of [{kind:'project',id:f.main.id},{kind:'group',id:group.id},{kind:'all'}]) {
    const edited = await response<Saved>(await f.request(f.admin,url,'PATCH',{share}),200);
    assert.deepEqual(edited.share,share);
    assert.deepEqual(await response(await f.request(f.member,url),200),edited);
    await response(await f.request(f.outsider,url),share.kind === 'all' ? 200 : 404);
    await response(await f.request(f.viewer,url),share.kind === 'group' ? 404 : 200);
    await response(await f.request(f.member,url,'PATCH',{name:'Перехват',subscribed:true}),403);
    await response(await f.request(f.member,url,'DELETE'),403);
  }
  const valid = await response<Saved>(await f.request(f.admin,url,'PATCH',{q:'project = SHIP ORDER BY rank'}),200);
  assert.equal(valid.q,'project = SHIP ORDER BY rank');
  assert.equal((await response<Saved>(await f.request(f.member,url),200)).subscribed,false);
  await response(await f.request(f.admin,url,'PATCH',{q:'due >= "не дата"'}),400);
  assert.equal((await response<Saved>(await f.request(f.admin,url),200)).q,valid.q);
  const flags = await response<Saved>(await f.request(f.member,url,'PATCH',{favorite:true,subscribed:true}),200);
  assert.ok(flags.favorite && flags.subscribed);
  assert.equal((await response<Saved>(await f.request(f.admin,url),200)).favorite,false);
  await response(await f.request(f.admin,path,'POST',{...baseFilter,name:'Закрытые рейсы',share:{kind:'all'}}),201);
  await response(await f.request(f.outsider,path,'POST',{...baseFilter,name:'Закрытый личный фильтр'}),201);
  const first = await response<Page<Saved>>(await f.request(f.member,path+'?limit=1'),200);
  assert.ok(first.nextCursor);
  const second = await response<Page<Saved>>(await f.request(f.member,path+'?limit=1&cursor='+first.nextCursor),200);
  assert.equal(second.nextCursor,null);
  assert.deepEqual([first.items[0]!.name,second.items[0]!.name].sort(),[baseFilter.name,'Закрытые рейсы'].sort());
  await response(await f.request(f.admin,url,'PATCH',{share:empty}),200);
  await response(await f.request(f.member,url),404);
  assert.equal((await response<Page<Saved>>(await f.request(f.member,path),200)).items.length,1);
  await response(await f.request(f.admin,url,'DELETE'),204);
  await response(await f.request(f.admin,url),404);
});

test('filter and group endpoints reject malformed input, nonexistent targets and unauthorized shares', async t => {
  const f = await issueFixture(t);
  const url = path+'/'+randomUUID();
  for (const [target,method,body,status] of [
    [path,'POST',{...baseFilter,name:'Ж'.repeat(121)},400],
    [path,'POST',{...baseFilter,q:'status ='},400],
    [path,'POST',{...baseFilter,share:{kind:'project',id:randomUUID()}},404],
    [path,'POST',{...baseFilter,share:{kind:'group',id:randomUUID()}},404],
    [path,'POST',{...baseFilter,share:{kind:'group',id:'мимо'}},400],
    [path+'/не-uuid','GET',undefined,400],[url,'GET',undefined,404],[url,'DELETE',undefined,404],
    [url,'PATCH',{favorite:true},404],[path+'?cursor=мусор','GET',undefined,400],['/query/groups?limit=0','GET',undefined,400],
  ] as const) {
    const res = await f.request(f.admin,target,method,body);
    assert.equal(res.status,status,method+' '+target+' '+await res.text());
  }
  for (const body of [{kind:'project',id:f.main.id},{kind:'group',id:randomUUID()}]) {
    await response(await f.request(f.outsider,path,'POST',{...baseFilter,share:body}),404);
  }
});

test('CSV exports every page in TQL order with escaped visible fields, and never includes another project', async t => {
  const f = await issueFixture(t);
  const secret = await f.project('OPS',f.outsider);
  await response(await f.request(f.outsider,'/projects/'+secret.id+'/issues','POST',{title:'Секретный маршрут'}),201);
  const title = 'Доставка, склад "Восток"';
  const sample = await response<Issue>(await f.request(f.admin,f.list,'POST',{title,description:'Закрытая подробность для экспорта'}),201);
  await f.db.pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
    SELECT project_id,n,type_id,status_id,priority_id,'Межскладской рейс '||n,author_id
    FROM issues CROSS JOIN generate_series(2,104) n WHERE id=$1`,[sample.id]);
  await f.db.pool.query("UPDATE issues SET title='=42' WHERE project_id=$1 AND number=104",[f.main.id]);
  const exported = await f.request(f.viewer,'/query/export?'+new URLSearchParams({q:'ORDER BY rank ASC'}));
  assert.equal(exported.status,200);
  assert.match(exported.headers.get('content-type') ?? '',/text\/csv/);
  assert.match(exported.headers.get('content-disposition') ?? '',/attachment/);
  const csv = await exported.text();
  assert.doesNotMatch(csv,/Секретный маршрут|Закрытая подробность|OPS-/);
  const lines = csv.trimEnd().split('\r\n');
  assert.equal(lines.length,105);
  assert.equal(lines[0],'Ключ задачи,Название');
  assert.equal(lines[1],'SHIP-1,"Доставка, склад ""Восток"""');
  assert.equal(lines[103],'SHIP-103,Межскладской рейс 103');
  assert.equal(lines[104],"SHIP-104,'=42");
  const hidden = await f.request(f.viewer,'/query/export?'+new URLSearchParams({q:'project = OPS'}));
  assert.equal((await hidden.text()).trim(),'Ключ задачи,Название');
  await response(await f.request(f.viewer,'/query/export?other=мусор'),400);
  await response(await f.request(f.viewer,'/query/export?q=absent%20%3D%203'),400);
});

test('an owner who left a group can rename the filter but cannot grant that group again', async t => {
  const f = await issueFixture(t);
  const {rows: [group]} = await f.db.pool.query("INSERT INTO permission_groups(name) VALUES ('Ночная смена') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members VALUES ($1,$2)', [group.id, f.admin.id]);
  const share = {kind:'group',id:group.id};
  const filter = await response<Saved>(await f.request(f.admin,path,'POST',{...baseFilter,share}),201);
  const url = path+'/'+filter.id;
  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2',[group.id,f.admin.id]);
  const renamed = await response<Saved>(await f.request(f.admin,url,'PATCH',{name:'Маршруты понедельника'}),200);
  assert.deepEqual(renamed.share,share);
  await response(await f.request(f.admin,url,'PATCH',{share:{kind:'group',id:(await f.db.pool.query("INSERT INTO permission_groups(name) VALUES ('Дневная смена') RETURNING id")).rows[0].id}}),404);
  assert.equal((await response<Saved>(await f.request(f.admin,url),200)).name,'Маршруты понедельника');
  const fixed = await response<Saved>(await f.request(f.admin,url,'PATCH',{name:'Мои маршруты',share:empty}),200);
  assert.deepEqual(fixed.share,empty);
});

test('CSV uses UTF-8 BOM, the selected issue columns and localized dates and numbers', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Проверить склад',assigneeId:f.member.id,dueDate:'2026-11-29',
  }),201);
  await f.db.pool.query("UPDATE issues SET number=13002, updated_at='2026-11-27T08:30:00Z' WHERE id=$1",[issue.id]);
  const url = '/query/export?'+new URLSearchParams({q:'',columns:'key,title,status,assignee,priority,updatedAt,dueDate,number'});
  const stream = await f.request(f.member,url);
  assert.equal(stream.status,200,await stream.clone().text());
  const bytes = Buffer.from(await stream.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0,3)],[0xef,0xbb,0xbf]);
  const stamp = new Intl.DateTimeFormat('ru',{dateStyle:'medium',timeStyle:'short',timeZone:'UTC'}).format(new Date('2026-11-27T08:30:00Z'));
  const day = new Intl.DateTimeFormat('ru',{dateStyle:'medium',timeZone:'UTC'}).format(new Date('2026-11-29'));
  const cell = (s: string) => s.includes(',') ? '"'+s+'"' : s;
  assert.equal(bytes.subarray(3).toString(), 'Ключ задачи,Название,Статус,Исполнитель,Приоритет,Дата обновления,Срок,Номер задачи\r\n'+
    ['SHIP-13002','Проверить склад','К выполнению','Ведущий Карандашей','Средний',stamp,day,new Intl.NumberFormat('ru').format(13002)].map(cell).join(',')+'\r\n');
  await response(await f.request(f.viewer,'/query/export?columns=key,password_hash'),400);
});

test('full-text CSV fetches cursor batches from a single snapshot while issue data changes', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'До отправки рейса'}),201);
  await f.db.pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
    SELECT project_id,n,type_id,status_id,priority_id,'До отправки '||n,author_id
    FROM issues CROSS JOIN generate_series(2,1001) n WHERE id=$1`,[issue.id]);
  await f.db.pool.query("UPDATE issues SET created_at=now()-number*interval '1 second'");
  const gate = 20530;
  await f.db.pool.query(`CREATE FUNCTION export_barrier(n int) RETURNS int LANGUAGE plpgsql VOLATILE AS $$
    BEGIN IF n=1 THEN PERFORM pg_advisory_xact_lock(${gate}); END IF; RETURN n; END $$`);
  const remove = registerQueryField('exportGate',{kind:'number',expression:'export_barrier(i.number)'});
  t.after(remove);
  const lock = await f.db.pool.connect();
  let download: Promise<Response> | undefined;
  try {
    await lock.query('SELECT pg_advisory_lock($1)',[gate]);
    download = f.request(f.viewer,'/query/export?'+new URLSearchParams({q:'text ~ "отправка" AND exportGate > 0'}));
    const start = Date.now();
    while (!(await f.db.pool.query("SELECT 1 FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND locktype='advisory' AND objid=$1 AND NOT granted",[gate])).rowCount) {
      assert.ok(Date.now()-start < 1800,'first page must take a snapshot');
      await new Promise(resolve => setTimeout(resolve,10));
    }
    const {rows: [fetch]} = await f.db.pool.query(`SELECT a.query FROM pg_stat_activity a JOIN pg_locks l USING (pid)
      WHERE a.datname=current_database() AND l.locktype='advisory' AND l.objid=$1 AND NOT l.granted`,[gate]);
    assert.match(fetch.query,/^FETCH\s/i);
    await f.db.pool.query("UPDATE issues SET title='Уже отправили' WHERE number=1001");
  } finally {
    await lock.query('SELECT pg_advisory_unlock($1)',[gate]);
    lock.release();
  }
  const csv = await (await download).text();
  assert.equal(csv.trimEnd().split('\r\n').at(-1),'SHIP-1001,До отправки 1001');
});

test('full-text CSV accepts the row limit exactly and reports overflow before sending a file', async t => {
  const f = await issueFixture(t);
  const previous = process.env.QUERY_EXPORT_MAX_ROWS;
  process.env.QUERY_EXPORT_MAX_ROWS = '1024';
  t.after(() => {
    if (previous === undefined) delete process.env.QUERY_EXPORT_MAX_ROWS;
    else process.env.QUERY_EXPORT_MAX_ROWS = previous;
  });
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Приёмка накладной'}),201);
  await f.db.pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
    SELECT project_id,n,type_id,status_id,priority_id,'Архив накладных '||n,author_id
    FROM issues CROSS JOIN generate_series(2,1025) n WHERE id=$1`,[issue.id]);
  const csv = (q: string) => f.request(f.viewer,'/query/export?'+new URLSearchParams({q}));
  const exact = await csv('text ~ "накладная" AND rank <= 1024');
  assert.equal(exact.status,200);
  assert.equal((await exact.text()).trimEnd().split('\r\n').length,1025);
  const overflow = await csv('text ~ "накладная"');
  assert.equal(overflow.status,422);
  const {error} = await overflow.json() as {error:{code:string;message:string}};
  assert.equal(error.code,'TQL_EXPORT_LIMIT');
  assert.match(error.message,/1024/);
  assert.match(error.message,/строк/i);
});

test('CSV has an independent export deadline and each cursor fetch has a two-second deadline', async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.member,f.list,'POST',{title:'Сверить ведомость доставки'}),201);
  await f.db.pool.query(`CREATE FUNCTION export_delay(value int, seconds float8) RETURNS int LANGUAGE plpgsql VOLATILE AS $$
    BEGIN PERFORM pg_sleep(seconds); RETURN value; END $$`);
  t.after(registerQueryFieldProvider(async client => {
    await client.query('SELECT pg_sleep(1.1)');
    return [
      {name:'exportFast',kind:'number',expression:'export_delay(i.number,1.1)'},
      {name:'exportSlow',kind:'number',expression:'export_delay(i.number,4)'},
    ];
  }));
  const csv = (field: string) => f.request(f.viewer,'/query/export?'+new URLSearchParams({q:field+' > 0'}));
  const success = await csv('exportFast');
  assert.equal(success.status,200);
  assert.match(await success.text(),/SHIP-1/);

  const started = performance.now();
  const tooSlow = await response<{error:{code:string}}>(await csv('exportSlow'),422);
  assert.equal(tooSlow.error.code,'TQL_TIMEOUT');
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 1900 && elapsed < 3000, 'expected a two-second fetch deadline, got ' + elapsed + ' ms');

  const previous = process.env.QUERY_EXPORT_TIMEOUT_MS;
  process.env.QUERY_EXPORT_TIMEOUT_MS = '250';
  try {
    const timedOut = await response<{error:{code:string}}>(await csv('exportFast'),422);
    assert.equal(timedOut.error.code,'TQL_TIMEOUT');
  } finally {
    if (previous === undefined) delete process.env.QUERY_EXPORT_TIMEOUT_MS;
    else process.env.QUERY_EXPORT_TIMEOUT_MS = previous;
  }
});
