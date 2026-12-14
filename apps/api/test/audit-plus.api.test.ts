import assert from 'node:assert/strict';
import {test} from 'node:test';
import {hashPassword} from '../src/modules/sessions';
import {issueFixture, response} from './issues-fixture';

const audit = '/admin/audit';
type Entry = {id:string; actorId:string|null; action:string; event:string|null; outcome:string; area:string; level:string};
type Page = {items:Entry[]; nextCursor:string|null};
type Settings = {version:number; coverage:Record<string,string>; streamEnabled:boolean};

test('audit coverage is versioned and preserves previously recorded entries', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const settings = audit+'/settings';
  await response(await f.request(f.member,settings),403);
  const initial = await response<Settings>(await f.request(f.admin,settings),200);
  const token = await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Чтение проектов',scopes:['read'],
  }),201);
  await response(await fetch(f.base+settings,{headers:{authorization:'Bearer '+token.secret}}),403);
  const group = () => f.request(f.admin,'/permissions/directory/groups','POST',{name:'Группа '+crypto.randomUUID()});
  await response(await group(),201);
  const query = '?action=permission-directory.admin&area=permissions';
  const before = await response<Page>(await f.request(f.admin,audit+query),200);
  assert.equal(before.items.length,1);
  const update = {...initial,coverage:{...initial.coverage,permissions:'off'}};
  const results = await Promise.all(Array.from({length:2},()=>f.request(f.admin,settings,'PUT',update)));
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  await response(await group(),201);
  const after = await response<Page>(await f.request(f.admin,audit+query),200);
  assert.deepEqual(after.items,before.items);
  await response(await f.request(f.admin,settings,'PUT',{...initial,coverage:{...initial.coverage,permissions:'unknown'}}),400);

  const issue = () => f.request(f.member,f.list,'POST',{title:'Рабочая задача '+crypto.randomUUID()});
  await response(await issue(),201);
  const activity = audit+'?action=issue.create&area=content';
  assert.equal((await response<Page>(await f.request(f.admin,activity),200)).items.length,0);
  const saved = await response<Settings>(await f.request(f.admin,settings,'PUT',{
    ...update,version:initial.version+1,coverage:{...update.coverage,content:'full'},
  }),200);
  assert.equal(saved.coverage.content,'full');
  await response(await issue(),201);
  const full = await response<Page>(await f.request(f.admin,activity),200);
  assert.deepEqual(full.items.map(row=>row.level),['full']);
});

test('audit export applies filters and emits CSV, JSON and JSON Lines without request content', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const route = audit+'/export';
  await response(await f.request(f.member,route+'?format=csv'),403);
  await response(await f.request(f.admin,route+'?format=xml'),400);
  const title = 'Текст запроса, который нельзя раскрывать '+crypto.randomUUID();
  await response(await f.request(f.admin,'/permissions/directory/groups','POST',{name:title}),201);
  const filter = '?action=permission-directory.admin&format=';
  const rows = await response<Entry[]>(await f.request(f.admin,route+filter+'json'),200);
  assert.equal(rows.length,1);
  assert.equal(rows[0]?.actorId,f.admin.id);
  assert.equal(rows[0]?.area,'permissions');
  const csv = await f.request(f.admin,route+filter+'csv');
  assert.equal(csv.status,200);
  assert.match(csv.headers.get('content-type') ?? '',/^text\/csv/);
  const body = await csv.text();
  assert.ok(body.includes(rows[0]!.id));
  assert.ok(!body.includes(title));
  const file = await f.request(f.admin,route+filter+'jsonl');
  assert.equal(file.status,200);
  assert.deepEqual((await file.text()).trim().split('\n').map(line=>JSON.parse(line)),rows);
});

test('organization audit records failed and successful sign-in and sign-out without retaining credentials', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const credentials = {email:'operator-'+crypto.randomUUID()+'@example.test',password:'пароль '+crypto.randomUUID()};
  const signIn = (body:unknown) => fetch(f.base+'/auth/login',{method:'POST',headers:{
    'content-type':'application/json',origin:'http://taskcup.test','x-taskcup-request':'1',
  },body:JSON.stringify(body)});
  await response(await signIn(credentials),401);
  const {rows:[operator]} = await f.db.pool.query<{email:string}>('UPDATE users SET password_hash=$2 WHERE id=$1 RETURNING email',
    [f.member.id,await hashPassword(credentials.password)]);
  await response(await signIn({email:operator!.email,password:credentials.password}),200);
  await response(await f.request(f.member,'/auth/logout','POST'),204);
  const {items}=await response<Page>(await f.request(f.admin,audit+'?area=security'),200);
  assert.ok(items.some(row=>row.event==='signedIn' && row.outcome==='success'));
  assert.ok(items.some(row=>row.event==='signInFailed' && row.outcome==='failure' && row.actorId===null));
  assert.ok(items.some(row=>row.event==='signedOut' && row.actorId===f.member.id));
  for (const secret of Object.values(credentials)) assert.ok(!JSON.stringify(items).includes(secret));
});

test('issue CSV export emits one committed detection signal with the actual row count', async t => {
  const f = await issueFixture(t);
  for (const title of ['Проверка остатков','Доставка в Севилью']) {
    await response(await f.request(f.member,f.list,'POST',{title}),201);
  }
  const count = async () => (await f.db.pool.query<{payload:{id:string;kind:string;count:number}}>(
    "SELECT payload FROM outbox_events WHERE type='security-detect.activity' AND payload->>'kind'='massExport'",
  )).rows.map(row=>row.payload);
  await response(await f.request(f.member,'/query/export?columns=password_hash'),400);
  assert.deepEqual(await count(),[]);
  const csv = await f.request(f.member,'/query/export');
  assert.equal(csv.status,200);
  assert.match(await csv.text(),/Доставка в Севилью/);
  assert.deepEqual(await count(),[{id:f.member.id,kind:'massExport',count:2}]);
});
