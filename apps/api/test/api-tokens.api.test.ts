import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/bootstrap';
import { Database } from '../src/core';
import { issueFixture, response, waitForIssueCounterLock, type IssueTestUser } from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
async function issueToken(f: Fixture, owner: IssueTestUser, scopes: string[], path = '/profile/tokens') {
  return response<{id:string; secret:string; expiresAt:string}>(await f.request(owner, path, 'POST', {
    name:'Синхронизация склада', scopes,
  }), 201);
}
function api(f: Fixture, secret: string, path: string, method = 'GET', body?: unknown) {
  return fetch(f.base + path, {method, headers:{authorization:'Bearer ' + secret,'content-type':'application/json'},
    body:body === undefined ? undefined : JSON.stringify(body)});
}

test('PAT scopes intersect live project rights and protect credentials', async t => {
  const f = await issueFixture(t);
  const read = await issueToken(f, f.member, ['read']);
  assert.match(read.secret, /^trk_/);
  assert.ok(Math.abs(Date.parse(read.expiresAt) - Date.now() - 90 * 86400000) < 120000);
  const write = await issueToken(f, f.member, ['write']);
  const project = '/projects/' + f.main.id;
  const page = await response<{items:{id:string}[]}>(await api(f, read.secret, '/projects'), 200);
  assert.deepEqual(page.items.map(p=>p.id), [f.main.id]);
  assert.equal((await api(f, read.secret, f.list, 'POST', {title:'Заявка'})).status, 403);
  const issue = await response<{title:string}>(await api(f, write.secret, f.list, 'POST', {title:'Заявка'}), 201);
  assert.equal(issue.title, 'Заявка');
  const listed = await response<{items:{id:string; lastUsedAt:string; lastUsedIp:string}[]}>(await f.request(f.member,'/profile/tokens'),200);
  const used = listed.items.find(x=>x.id===read.id)!;
  assert.ok(used.lastUsedAt && used.lastUsedIp);
  assert.ok(!JSON.stringify(listed).includes(read.secret));
  await api(f, read.secret, project);
  const again = await response<typeof listed>(await f.request(f.member,'/profile/tokens'),200);
  assert.equal(again.items.find(x=>x.id===read.id)!.lastUsedAt, used.lastUsedAt);
  await f.db.pool.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2", [f.main.id,f.member.id]);
  assert.equal((await api(f, write.secret, f.list, 'POST', {title:'Отказ'})).status, 403);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const privileged = await issueToken(f, f.admin, ['system:admin','project:admin','write','read']);
  for (const path of ['/profile/tokens','/profile/password','/auth/logout','/auth/login','/service-accounts','/users/'+f.member.id+'/reset']) {
    assert.equal((await api(f, privileged.secret, path, 'POST', {})).status,403,path);
  }
  await response(await fetch(f.base + project,{headers:{cookie:f.member.cookie,authorization:'Bearer '+read.secret}}),400);
  await response(await f.request(f.member,'/profile/tokens/'+read.id,'DELETE'),204);
  const denied = await response(await api(f, read.secret, project),401);
  for (const secret of ['bad',write.secret]) {
    await f.db.pool.query("UPDATE api_tokens SET expires_at=now() WHERE id=$1",[write.id]);
    assert.deepEqual(await response(await api(f, secret, project),401),denied);
  }
  const live = await issueToken(f, f.member, ['read']);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.member.id]);
  assert.deepEqual(await response(await api(f, live.secret, project),401),denied);
});

test('service accounts inherit project and issue visibility and lose tokens on disable', async t => {
  const f = await issueFixture(t);
  const payload = {name:'Дежурный бот'};
  await response(await f.request(f.member,'/service-accounts','POST',payload),403);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const bot = await response<{id:string; email:string; serviceAccount:boolean}>(await f.request(f.admin,'/service-accounts','POST',payload),201);
  assert.equal(bot.serviceAccount,true);
  await response(await f.request(f.admin,'/users/'+bot.id+'/reset','POST'),404);
  await response(await f.request(f.admin,'/auth/login','POST',{email:bot.email,password:'нет пароля'}),401);
  const token = await issueToken(f, f.admin, ['write'], '/service-accounts/'+bot.id+'/tokens');
  await response(await api(f,token.secret,'/profile','PATCH',{name:'Подмена бота',language:'ru',theme:'system'}),403);
  const group = await response<{id:string}>(await f.request(f.admin,'/permissions/directory/groups','POST',{name:'Складские интеграции'}),201);
  await response(await f.request(f.admin,'/permissions/directory/groups/'+group.id+'/members/'+bot.id,'PUT'),204);
  await f.db.pool.query("INSERT INTO permission_assignments(project_id,role_id,group_id) VALUES($1,'viewer',$2)",[f.main.id,group.id]);
  // Human accounts can use authenticated-user project grants; a bot must be enrolled in the project.
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'authenticated') WHERE action IN ('issue.view','project.view')");

  const hidden = await f.project('HIDDEN');
  const unassignedIssue = await response<{key:string}>(await f.request(f.admin,'/projects/'+hidden.id+'/issues','POST',{title:'Без участия робота'}),201);
  await response(await api(f,token.secret,'/issues/'+unassignedIssue.key),404);
  const actual = await response(await api(f,token.secret,'/projects/'+hidden.id),404);
  assert.deepEqual(await response(await api(f,token.secret,'/projects/'+randomUUID()),404),actual);
  for (const id of [hidden.id,randomUUID()])
    assert.deepEqual(await response(await api(f,token.secret,'/projects/'+id+'/permissions'),404),actual);
  const board = await response<{id:string}>(await f.request(f.admin,'/projects/'+hidden.id+'/boards','POST',{name:'Доска закрытого проекта',kind:'kanban'}),201);
  const hiddenBoard = await response(await api(f,token.secret,'/boards/'+board.id),404);
  assert.deepEqual(await response(await api(f,token.secret,'/boards/'+randomUUID()),404),hiddenBoard);
  const page = await response<{items:{id:string}[]}>(await api(f,token.secret,'/projects'),200);
  assert.deepEqual(page.items.map(p=>p.id),[f.main.id]);
  const item = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Скрытая заявка'}),201);
  const level = await f.db.pool.query("INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Закрыто',ARRAY['role:admin']) RETURNING id",[f.main.id]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[level.rows[0].id,item.id]);
  await response(await api(f,token.secret,'/issues/'+item.key),404);
  await response(await f.request(f.admin,'/service-accounts/'+bot.id,'PATCH',{active:false}),200);
  await response(await api(f,token.secret,'/projects'),401);
  await response(await f.request(f.admin,'/service-accounts/'+bot.id,'PATCH',{active:true}),200);
  await response(await api(f,token.secret,'/projects'),401);
  await response(await f.request(f.admin,'/service-accounts/not-id/tokens','POST',{}),400);
  for (const body of [{scopes:['unknown']},{name:'неверный срок',scopes:['read'],days:366}])
    await response(await f.request(f.admin,'/profile/tokens','POST',body),400);
});

test('session administrator lists and revokes other owners via keyset; a user can manage only their own tokens', async t => {
  const f = await issueFixture(t);
  const first = await issueToken(f, f.member, ['read']);
  const second = await issueToken(f, f.member, ['write']);
  const third = await issueToken(f, f.viewer, ['read']);
  await response(await f.request(f.admin, '/admin/tokens'),403);
  await response(await f.request(f.viewer, '/profile/tokens/'+first.id, 'DELETE'),404);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  type Page = {items:{id:string; ownerId:string}[]; nextCursor:string|null};
  const one = await response<Page>(await f.request(f.admin, '/admin/tokens?limit=1&ownerId='+f.member.id),200);
  const two = await response<Page>(await f.request(f.admin, '/admin/tokens?limit=1&ownerId='+f.member.id+'&cursor='+one.nextCursor),200);
  assert.deepEqual([...one.items,...two.items].map(x=>x.id),[second.id,first.id]);
  assert.equal(two.nextCursor,null);
  const mine = await response<Page>(await f.request(f.viewer,'/profile/tokens'),200);
  assert.deepEqual(mine.items.map(x=>x.id),[third.id]);
  await response(await f.request(f.admin, '/admin/tokens/'+first.id, 'DELETE'),204);
  await response(await api(f, first.secret, '/profile'),401);
  const {rows:[stored]} = await f.db.pool.query('SELECT token_hash FROM api_tokens WHERE id=$1',[second.id]);
  assert.match(stored.token_hash,/^[0-9a-f]{64}$/);
});

test('in-flight issue creation completes consistently across token revocation; next request is unauthorized', async t => {
  const f = await issueFixture(t);
  const token = await issueToken(f, f.member, ['write']);
  const lock = await f.db.pool.connect();
  let pending: Promise<Response> | undefined;
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT 1 FROM issue_counters WHERE project_id=$1 FOR UPDATE',[f.main.id]);
    pending = api(f,token.secret,f.list,'POST',{title:'Сверить отгрузку перед отзывом'});
    await waitForIssueCounterLock(f.db.pool, lock);
    await response(await f.request(f.member,'/profile/tokens/'+token.id,'DELETE'),204);
    await response(await api(f,token.secret,'/profile'),401);
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
    await pending?.catch(() => undefined);
  }
  const created = await response<{title:string}>(await pending,201);
  assert.equal(created.title,'Сверить отгрузку перед отзывом');
});

test('project and system administration scopes have independent grants', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  for (const scope of ['read','write','project:admin','system:admin']) {
    const token = await issueToken(f,f.admin,[scope]);
    const project = '/projects/' + f.main.id;
    const current = await response<{actions:string[]}>(await api(f,token.secret,project),200);
    assert.equal(current.actions.includes('project.update'),scope === 'project:admin');
    const edited = await api(f,token.secret,project,'PATCH',{description:'Программа отгрузок'});
    if (scope === 'project:admin') {
      const data = await response<{description:string}>(edited,200);
      assert.equal(data.description,'Программа отгрузок');
    } else await response(edited,403);
    const preferences = await api(f,token.secret,'/profile','PATCH',{name:'Архивариус Декораций',language:'ru',theme:'system'});
    await response(preferences,scope === 'write' ? 200 : 403);
    const users = await api(f,token.secret,'/users');
    if (scope === 'system:admin') {
      const data = await response<{items:{name:string}[]}>(users,200);
      assert.ok(data.items.some(x => x.name==='Архивариус Декораций'));
    } else await response(users,403);
  }
});

test('project administrators can enroll a bot and distinguish it in the candidate and member lists', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const bot = await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Приёмщик склада'}),201);
  const project = '/projects/'+f.main.id;
  const choices = await response<{items:{id:string;serviceAccount?:boolean}[]}>(await f.request(f.admin,project+'/candidates?q='+encodeURIComponent('Приёмщик')),200);
  assert.equal(choices.items.find(c=>c.id===bot.id)?.serviceAccount,true);
  await response(await f.request(f.admin,project+'/members','POST',{userId:bot.id,role:'viewer'}),201);
  const members = await response<{items:{userId:string;serviceAccount?:boolean}[]}>(await f.request(f.viewer,project+'/members'),200);
  assert.equal(members.items.find(m=>m.userId===bot.id)?.serviceAccount,true);
});

test('proxy Basic auth leaves public and protected cookie routes and CSRF intact', async t => {
  const f = await issueFixture(t);
  const basic = 'Basic ' + Buffer.from('proxy:its-own-password').toString('base64');
  const get = (path: string, authorization: string, cookie?: string) =>
    fetch(f.base + path, {headers: {authorization, ...(cookie ? {cookie} : {})}});
  await t.test('protected route with Basic and cookie', async () => {
    const profile = await response<{id:string}>(await get('/profile',basic,f.member.cookie),200);
    assert.equal(profile.id,f.member.id);
    await response(await get('/profile',basic),401);
  });
  await t.test('public route with Basic, with or without cookie', async () => {
    for (const cookie of [undefined,f.member.cookie]) {
      const setup = await response<{required:boolean}>(await get('/auth/setup',basic,cookie),200);
      assert.equal(typeof setup.required,'boolean');
    }
  });
  await t.test('Basic preserves CSRF and mixed-case Bearer remains exclusive', async () => {
    const headers = {cookie:f.member.cookie,authorization:basic,'content-type':'application/json'};
    const patch = (csrf: Record<string,string>) => fetch(f.base+'/profile',{
      method:'PATCH',headers:{...headers,...csrf},
      body:JSON.stringify({name:'Автор Изменений',language:'ru',theme:'system'}),
    });
    const denied = await response<{error:{code:string}}>(await patch({}),403);
    assert.equal(denied.error.code,'CSRF_REJECTED');
    const profile = await response<{name:string}>(await patch({origin:'http://taskcup.test','x-taskcup-request':'1'}),200);
    assert.equal(profile.name,'Автор Изменений');
    const token = await issueToken(f,f.member,['read']);
    const bearer = 'bEaReR ' + token.secret;
    await response(await get('/profile',bearer),200);
    await response(await get('/profile',bearer,f.member.cookie),400);
    await response(await get('/auth/setup','BEARER'),401);
  });
});

function setting(t: TestContext, name: string, value: string) {
  const old = process.env[name];
  process.env[name] = value;
  t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
}

test('small token budgets serve multiple requests per database update', async t => {
  setting(t,'TOKEN_RATE_LIMIT','7');
  const f = await issueFixture(t);
  const token = await issueToken(f,f.member,['read']);
  const budgetVersion = async () => (await f.db.pool.query<{version:string}>(
    'SELECT xmin::text AS version FROM api_token_budgets WHERE token_id=$1',[token.id],
  )).rows[0]!.version;
  await response(await api(f,token.secret,'/profile'),200);
  const version = await budgetVersion();
  await response(await api(f,token.secret,'/profile'),200);
  assert.equal(await budgetVersion(),version,'the second request must reuse the lease');
});

test('two API instances with separate pools share one per-token budget', async t => {
  setting(t,'TOKEN_RATE_LIMIT','24');
  setting(t,'TOKEN_RATE_WINDOW_MS','60000');
  setting(t,'TOKEN_RATE_WAIT_MS','150');
  const f = await issueFixture(t);
  const replica = await createApp();
  try {
    await replica.listen(0,'127.0.0.1');
    assert.notEqual(replica.get(Database).pool,f.db.pool);
    const urls = [f.base,(await replica.getUrl())+'/api'];
    const token = await issueToken(f,f.member,['read']);
    const statuses: number[] = [];
    for (let i=0;i<20;i++) {
      const pair = await Promise.all(urls.map(base => api({...f,base},token.secret,'/profile')));
      for (const result of pair) {
        statuses.push(result.status);
        if (result.status === 200) assert.equal((await response<{id:string}>(result,200)).id,f.member.id);
        else assert.equal((await response<{error:{code:string}}>(result,429)).error.code,'RATE_LIMITED');
      }
    }
    const admitted = statuses.filter(status=>status===200).length;
    assert.ok(admitted>=24 && admitted<=27,'expected 24 grants with one three-request lease of tolerance, got '+admitted);
  } finally { await replica.close(); }
});

test('retention purges old expired and revoked tokens and preserves recent and live tokens', async t => {
  setting(t,'TOKEN_RETENTION_DAYS','7');
  const f = await issueFixture(t);
  const issue = () => issueToken(f,f.member,['read']);
  const [live,recentExpired,oldExpired,recentRevoked,oldRevoked] =
    await Promise.all([issue(),issue(),issue(),issue(),issue()]);
  const expire = (id: string, days: number) => f.db.pool.query(
    "UPDATE api_tokens SET expires_at=now()-$2*interval '1 day' WHERE id=$1",[id,days],
  );
  await expire(recentExpired.id,1);
  await expire(oldExpired.id,8);
  await response(await f.request(f.member,'/profile/tokens/'+recentRevoked.id,'DELETE'),204);
  await response(await f.request(f.member,'/profile/tokens/'+oldRevoked.id,'DELETE'),204);
  const stored = async () => (await f.db.pool.query<{id:string}>('SELECT id FROM api_tokens')).rows.map(row=>row.id);
  await t.test('a recent revocation remains stored but is immediately unauthorized and unlisted', async () => {
    await response(await api(f,recentRevoked.secret,'/profile'),401);
    const list = await response<{items:{id:string}[]}>(await f.request(f.member,'/profile/tokens'),200);
    assert.ok(!list.items.some(token=>token.id===recentRevoked.id));
    assert.ok((await stored()).includes(recentRevoked.id),'retain recently revoked metadata through the retention window');
  });
  // Let the old-expiry test reach the boot cleanup even on builds with immediate revocation.
  if ((await stored()).includes(oldRevoked.id))
    await f.db.pool.query("UPDATE api_tokens SET revoked_at=now()-interval '8 days' WHERE id=$1",[oldRevoked.id]);
  const replica = await createApp();
  try {
    await replica.init();
    const deadline = performance.now()+1500;
    while ((await stored()).includes(oldExpired.id) && performance.now()<deadline) await delay(20);
    assert.deepEqual((await stored()).sort(),[live.id,recentExpired.id,recentRevoked.id].sort());
    await response(await api(f,live.secret,'/profile'),200);
    await response(await api(f,oldExpired.secret,'/profile'),401);
    await response(await api(f,oldRevoked.secret,'/profile'),401);
  } finally { await replica.close(); }
});

test('Mail and Git administration accept system administration tokens and personal mail settings follow read and write scopes', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const system = await issueToken(f, f.admin, ['system:admin']);
  const adminWrite = await issueToken(f, f.admin, ['write']);
  for (const path of ['/admin/mail/smtp','/vcs/connections']) {
    await response(await api(f, system.secret, path), 200);
    assert.equal((await api(f, adminWrite.secret, path)).status, 403, path);
  }
  const read = await issueToken(f, f.member, ['read']);
  const write = await issueToken(f, f.member, ['write']);
  const preferences = await response<Record<string,unknown>>(await api(f, read.secret, '/mail/preferences'), 200);
  assert.equal((await api(f, read.secret, '/mail/preferences', 'PUT', {...preferences, digest:'daily'})).status, 403);
  await response(await api(f, write.secret, '/mail/preferences', 'PUT', {...preferences, digest:'daily'}), 200);
  assert.equal((await response<{digest:string}>(await api(f, read.secret, '/mail/preferences'), 200)).digest, 'daily');
});
