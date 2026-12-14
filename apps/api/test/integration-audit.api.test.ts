import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { issueFixture, response } from './issues-fixture';

type Row = {id:string; actorId:string; credentialId:string|null; via:string; action:string;
  projectId:string|null; objectId:string|null; at:string; ip:string; userAgent:string; outcome:string; details:unknown};
type Page = {items:Row[]; nextCursor:string|null};
test('audit records administrative sessions and bearer changes atomically with allowlisted details', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const route = '/admin/audit';
  await response(await f.request(f.member,route),403);
  const marker = 'секретная информация ' + randomUUID();
  const token = await response<{secret:string; id:string}>(
    await f.request(f.member,'/profile/tokens','POST',{name:'Запись статусов склада',scopes:['write']}),201);
  const headers = {authorization:'Bearer '+token.secret,'content-type':'application/json','user-agent':'curl/8.7.1 internal-label'};
  const create = () => fetch(f.base + f.list,{method:'POST',headers,body:JSON.stringify({title:marker})});
  const issue = await response<{id:string}>(await create(),201);
  const page = async (q='') => response<Page>(await f.request(f.admin,route+q),200);
  const entries = await page();
  const mutation = entries.items.find(e=>e.objectId===issue.id)!;
  assert.equal(mutation.projectId,f.main.id);
  assert.equal(mutation.actorId,f.member.id);
  assert.equal(mutation.credentialId,token.id);
  assert.equal(mutation.via,'token');
  assert.equal(mutation.action,'issue.create');
  assert.equal(mutation.outcome,'success');
  assert.equal(mutation.ip,'127.0.0.1');
  assert.equal(mutation.userAgent,'curl/8.7.1');
  assert.deepEqual(mutation.details,{method:'POST',route:'/projects/:projectId/issues'});
  assert.equal(entries.items.find(e=>e.objectId===token.id)?.via,'session');
  for (const secret of [token.secret,marker,'internal-label']) assert.ok(!JSON.stringify(entries).includes(secret));
  const facet = '?actorId='+f.member.id+'&projectId='+f.main.id+'&action=issue.create&from='+
    new Date(Date.now()-60000).toISOString()+'&to='+new Date(Date.now()+60000).toISOString();
  assert.deepEqual((await page(facet)).items,[mutation]);
  assert.deepEqual((await page('?actorId='+f.outsider.id)).items,[]);
  const first = await page('?limit=1');
  assert.ok(first.nextCursor);
  assert.equal((await page('?limit=1&cursor='+first.nextCursor)).items[0]!.id,entries.items[1]!.id);
  for (const q of ['?actorId=мусор','?from=вчера','?from=2026-01-01T00:00:00%2B99:99','?from=0001-01-01T00:00:01%2B12:00','?action=нет','?projectId=0','?limit=999999','?unknown=1',
    '?from=2026-01-01T00:00:00Z&to=2025-01-01T00:00:00Z'])
    await response(await f.request(f.admin,route+q),400);
  const group = await response<{id:string}>(await f.request(f.admin,'/permissions/directory/groups','POST',{name:marker}),201);
  assert.equal((await page('?action=permission-directory.admin')).items[0]!.objectId, group.id);
  const countBefore = (await page()).items.length;
  await response(await f.request(f.admin,'/permissions/directory/groups','POST',{name:marker}),409);
  assert.equal((await page()).items.length,countBefore);
  // Refusing the audit INSERT at COMMIT must also roll back the profile UPDATE.
  await f.db.pool.query(`ALTER TABLE audit_entries ADD CONSTRAINT temporary_audit_failure CHECK (action <> 'account.self')`);
  const patch = await fetch(f.base+'/profile',{method:'PATCH',headers,body:JSON.stringify({name:marker,language:'en',theme:'dark'})});
  assert.equal(patch.status,500);
  assert.notEqual((await f.db.pool.query('SELECT name FROM users WHERE id=$1',[f.member.id])).rows[0].name,marker);
  assert.equal((await page()).items.length,countBefore);
});

test('token admission waits within budget, isolates sessions and tokens and revalidates a queued token', async t => {
  const settings = {TOKEN_RATE_LIMIT:'1',TOKEN_RATE_WINDOW_MS:'360',TOKEN_RATE_WAIT_MS:'140'};
  for (const [key,value] of Object.entries(settings)) {
    const old = process.env[key];
    process.env[key]=value;
    t.after(()=>{ if (old===undefined) delete process.env[key]; else process.env[key]=old; });
  }
  const f = await issueFixture(t);
  const makeToken = () => f.request(f.member,'/profile/tokens','POST',{name:'Робот',scopes:['read']}).then(r=>response<{id:string;secret:string}>(r,201));
  const [one,two] = await Promise.all([makeToken(),makeToken()]);
  const get = (token: typeof one) => fetch(f.base+'/projects',{headers:{authorization:'Bearer '+token.secret}});
  await response(await get(one),200);
  const start = performance.now();
  const limited = get(one);
  await response(await get(two),200);
  await response(await f.request(f.member,'/projects'),200);
  const r = await limited;
  await response(r,429);
  assert.ok(Number(r.headers.get('Retry-After'))>=1);
  assert.ok(performance.now()-start >=100);
  await delay(140);
  await response(await get(one),200); // Refill falls within the wait deadline.
  await delay(235);
  const pending = get(one);
  await delay(30);
  await response(await f.request(f.member,'/profile/tokens/'+one.id,'DELETE'),204);
  await response(await pending,401);
});

test('bootstrap, administrator commands and retention identify the system and preserve only in-window entries', async t => {
  const {createTestServer, webSetupPayload} = await import('./harness');
  const {createFirstAdmin,resetAdminPassword} = await import('../src/modules/auth');
  const {AuditRetention} = await import('../src/modules/audit');
  const server = await createTestServer();
  t.after(()=>server.close());
  const setup = {email:'operator@example.test',name:'Первый оператор',password:'одноразовый пароль'};
  const profile = await response<{id:string}>(await fetch(server.base+'/auth/setup',{
    method:'POST',headers:{'content-type':'application/json',origin:'http://taskcup.test','x-taskcup-request':'1','user-agent':'device.internal.invalid'},
    body:JSON.stringify(webSetupPayload(setup)),
  }),201);
  const history = async () => (await server.db.pool.query('SELECT * FROM audit_entries ORDER BY at')).rows;
  assert.equal((await history()).length,1);
  const first = (await history())[0]!;
  assert.equal(first.object_id,profile.id);
  assert.equal(first.actor_id,null);
  assert.equal(first.via,'system');
  assert.equal(first.ip,'127.0.0.1');
  assert.equal(first.user_agent,'other');
  assert.equal(first.route,'/auth/setup');
  await resetAdminPassword(server.db,setup.email,'другой пароль администратора');
  const reset = (await history())[1]!;
  assert.equal(reset.route,'reset-password');
  assert.equal(reset.object_id,profile.id);
  assert.equal(reset.method,'CLI');
  await server.db.pool.query("UPDATE audit_entries SET at=now()-interval '36500 days' WHERE id=$1",[first.id]);
  await server.app.get(AuditRetention).purge();
  assert.deepEqual((await history()).map(e=>e.id),[reset.id]);
  await server.db.pool.query('DELETE FROM users WHERE id=$1',[profile.id]);
  const cli = await createFirstAdmin(server.db,setup);
  const created = (await history())[1]!;
  assert.equal(created.object_id,cli.id);
  assert.equal(created.route,'create-admin');
  for (const secret of Object.values(setup)) assert.ok(!JSON.stringify(await history()).includes(secret));
});

test('rate-budget leases cap concurrent replicas and reuse spare grants without rewriting the budget', async t => {
  const {TokenAdmission} = await import('../src/core/token-admission');
  const f = await issueFixture(t);
  const token = await response<{id:string}>(await f.request(f.member,'/profile/tokens','POST',{name:'Квота реплики',scopes:['read']}),201);
  const settings = {TOKEN_RATE_LIMIT:'24',TOKEN_RATE_WINDOW_MS:'60000',TOKEN_RATE_WAIT_MS:'1000'};
  for (const [key,value] of Object.entries(settings)) {
    const old = process.env[key];
    process.env[key]=value;
    t.after(()=>{ if (old===undefined) delete process.env[key]; else process.env[key]=old; });
  }
  const replicas = [new TokenAdmission(f.db),new TokenAdmission(f.db)];
  const stamp = async ()=>(await f.db.pool.query('SELECT xmin::text AS version FROM api_token_budgets WHERE token_id=$1',[token.id])).rows[0].version as string;
  assert.ok(!(await replicas[0]!.acquire(token.id)).retryAfter);
  const first = await stamp();
  assert.ok(!(await replicas[0]!.acquire(token.id)).retryAfter);
  assert.equal(await stamp(),first);
  const other = await Promise.all(Array.from({length:40},(_,i)=>replicas[i%2]!.acquire(token.id)));
  assert.equal(other.filter(result=>!result.retryAfter).length,22);
});

test('service tokens, issue security changes and workflow saves retain their actor, object and project', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const bot = await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Служба логистики'}),201);
  const token = await response<{id:string;secret:string}>(await f.request(f.admin,'/service-accounts/'+bot.id+'/tokens','POST',{
    name:'Обновление маршрутов', scopes:['write'],
  }),201);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,bot.id]);
  const issue = await response<{id:string;key:string}>(await fetch(f.base+f.list,{
    method:'POST',headers:{authorization:'Bearer '+token.secret,'content-type':'application/json'},
    body:JSON.stringify({title:'Доставка'}),
  }),201);
  const project = '/projects/'+f.main.id;
  const level = await response<{id:string}>(await f.request(f.admin,project+'/permission-levels','POST',{
    name:'Руководители маршрута',principals:['role:admin'],
  }),201);
  await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId:level.id}),204);
  const workflow = await response<{version:number;live:unknown}>(await f.request(f.admin,project+'/workflow'),200);
  await response(await f.request(f.admin,project+'/workflow/draft','PUT',{version:workflow.version,scheme:workflow.live}),200);
  const audit = await response<Page>(await f.request(f.admin,'/admin/audit?projectId='+f.main.id),200);
  const created = audit.items.find(e=>e.action==='issue.create')!;
  assert.equal(created.via,'service');
  assert.equal(created.actorId,bot.id);
  assert.equal(created.credentialId,token.id);
  assert.equal(created.objectId,issue.id);
  assert.equal(audit.items.find(e=>e.action==='permissions.security')?.objectId,issue.id);
  assert.equal(audit.items.find(e=>e.action==='workflow.manage')?.objectId,f.main.id);
  const instant = new Date().toISOString().slice(0,19) + '.123456Z';
  await f.db.pool.query('UPDATE audit_entries SET at=$2 WHERE id=$1',[created.id,instant]);
  const until = '/admin/audit?action=issue.create&to=';
  assert.equal((await response<Page>(await f.request(f.admin,until+instant),200)).items.length,1);
  assert.equal((await response<Page>(await f.request(f.admin,until+instant.replace('456Z','455Z')),200)).items.length,0);
});

test('credential audit keeps named action snapshots with allowlisted details', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const accountName = 'Интеграция склада';
  const tokenName = 'Сверка поставок';
  const bot = await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:accountName}),201);
  const token = await response<{id:string; secret:string}>(await f.request(f.admin,'/service-accounts/'+bot.id+'/tokens','POST',{
    name:tokenName,scopes:['read'],
  }),201);
  await response(await f.request(f.admin,'/admin/tokens/'+token.id,'DELETE'),204);
  await response(await f.request(f.admin,'/service-accounts/'+bot.id,'PATCH',{active:false}),200);
  await response(await f.request(f.admin,'/service-accounts/'+bot.id,'PATCH',{active:true}),200);
  const {items} = await response<{items:(Row & {event:string;objectName:string})[]}>(await f.request(f.admin,'/admin/audit'),200);
  assert.deepEqual(items.map(({event,objectId,objectName})=>[event,objectId,objectName]),[
    ['serviceAccountEnabled',bot.id,accountName],
    ['serviceAccountDisabled',bot.id,accountName],
    ['tokenRevoked',token.id,tokenName],
    ['tokenCreated',token.id,tokenName],
    ['serviceAccountCreated',bot.id,accountName],
  ]);
  for (const entry of items) assert.deepEqual(Object.keys(entry.details as object).sort(),['method','route']);
  assert.ok(!JSON.stringify(items).includes(token.secret));

  const sensitive = await response<{id:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Имя ' + token.secret,scopes:['read'],
  }),201);
  const refreshed = await response<{items:(Row & {event:string;objectName:string|null})[]}>(await f.request(f.admin,'/admin/audit'),200);
  const entry = refreshed.items.find(row=>row.objectId===sensitive.id);
  assert.equal(entry?.event,'tokenCreated');
  assert.equal(entry?.objectName,null);
  assert.ok(!JSON.stringify(refreshed).includes(token.secret));
});
