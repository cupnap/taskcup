import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createTestServer, webSetupPayload} from './harness';
import {issuedChallenge, solveChallenge} from './fixtures/login-proof';
import {AccessService, tokenHash} from '../src/core';

const admin = {
  email: 'security-admin@example.test', name: 'Ирина Воронова',
  password: 'Длинная парольная фраза для Taskcup 77!',
};
const password = 'Ещё одна длинная парольная фраза 91!';
const credentials = {email:admin.email,password:admin.password};
const settings = {
  passwordMinLength: 20, passwordMinScore: 0, passwordHistory: 2, passwordMaxAgeDays: 0,
  sessionHours: 4, idleMinutes: 15, rememberDays: 9, captchaAfter: 3,
  requireMfaGroupIds: [], adminReauthMinutes: 0, tokenVerification: false,
};

async function fixture(t: TestContext) {
  const server = await createTestServer();
  t.after(() => server.close());
  const request = (path: string, method = 'GET', body?: unknown, cookie = '', headers: Record<string,string> = {}) =>
    fetch(server.base + path, {
      method,
      headers: {...(cookie ? {cookie} : {}), origin: 'http://taskcup.test', 'x-taskcup-request': '1',
        'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 Firefox/150.0', ...headers},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const setup = await request('/auth/setup', 'POST', webSetupPayload(admin));
  assert.equal(setup.status, 201, await setup.clone().text());
  const login = (opts: object = {}) => request('/auth/login', 'POST', {...credentials, ...opts});
  const signIn = async (opts: object = {}) => cookieFrom(await login(opts));
  const cookie = await signIn();
  const {rows: [user]} = await server.db.pool.query<{id: string}>('SELECT id FROM users');
  return {...server, request, login, signIn, cookie, id: user!.id};
}

async function expectStatus(res: Response, status: number, code?: string) {
  const copy = await res.clone().text();
  assert.equal(res.status, status, copy);
  if (code) assert.equal((await res.json() as {error: {code: string}}).error.code, code);
}

async function cookieFrom(res: Response) {
  await expectStatus(res, 200);
  const cookie = res.headers.get('set-cookie');
  assert.ok(cookie);
  return cookie.split(';')[0]!;
}

test('CAPTCHA adds verification without replacing the five-attempt pair limit', async t => {
  const {request, login, db} = await fixture(t);
  for (let n=0; n<3; n++) await expectStatus(await login({password:'ошибочный пароль'}),401);
  await expectStatus(await login(),400,'CAPTCHA_REQUIRED');
  const proof = async () => solveChallenge(await issuedChallenge(await request('/auth/captcha','POST',{email:admin.email})));
  for (let n=0; n<2; n++) await expectStatus(await login({password:'ошибочный пароль',captcha:await proof()}),401);
  const limited = await login({captcha:await proof()});
  await expectStatus(limited,429,'RATE_LIMITED');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  await expectStatus(await login(),429,'RATE_LIMITED');
  await db.pool.query("UPDATE login_limits SET expires_at=now()-interval '1 second'");
  await cookieFrom(await login());
});

test('WebSudo protects issuing administrator tokens independently of email verification', async t => {
  const {request, cookie, db, id, signIn} = await fixture(t);
  const privileged = {name:'Резервный доступ', scopes:['system:admin']};
  const read = {name:'Чтение проектов', scopes:['read']};
  const issue = (body:object, session=cookie) => request('/profile/tokens','POST',body,session);
  const old = await issue(read);
  await expectStatus(old,201);
  const oldToken = await old.json() as {id:string};
  const revoke = (tokenId:string) => request('/profile/tokens/'+tokenId,'DELETE',undefined,cookie);
  const {rows:[member]} = await db.pool.query<{email:string}>(`INSERT INTO users(email,name,password_hash)
    SELECT 'engineering@example.test','Анна Климова',password_hash FROM users WHERE id=$1 RETURNING email`,[id]);
  const memberCookie = await signIn({email:member!.email});
  const bot = await request('/service-accounts','POST',{name:'Робот отчётности'},cookie);
  await expectStatus(bot,201);
  const {id:botId} = await bot.json() as {id:string};
  await expectStatus(await request('/admin/security','PUT',{...settings,adminReauthMinutes:10},cookie),200);
  await expectStatus(await request('/admin/audit','GET',undefined,cookie),403,'ADMIN_VERIFICATION_REQUIRED');
  await expectStatus(await issue(privileged),403,'ADMIN_VERIFICATION_REQUIRED');
  await expectStatus(await issue(read),403,'ADMIN_VERIFICATION_REQUIRED');
  await expectStatus(await issue(read,memberCookie),201);
  await expectStatus(await issue(privileged,memberCookie),400,'TOKEN_SCOPE_FORBIDDEN');
  await expectStatus(await request('/service-accounts','POST',{name:'Робот интеграции'},cookie),403,'ADMIN_VERIFICATION_REQUIRED');
  await expectStatus(await request('/service-accounts/'+botId+'/tokens','POST',read,cookie),403,'ADMIN_VERIFICATION_REQUIRED');
  await expectStatus(await request('/auth/admin/verify','POST',{password:admin.password},cookie),204);
  const issued = await issue(privileged);
  await expectStatus(issued,201);
  const token = await issued.json() as {id:string;secret:string};
  await expectStatus(await request('/admin/audit','GET',undefined,'',{authorization:'Bearer '+token.secret}),200);
  await expectStatus(await revoke(oldToken.id),204);
  await expectStatus(await request('/admin/security','PUT',{...settings,adminReauthMinutes:10,tokenVerification:true},cookie),200);
  await expectStatus(await issue(read),403,'TOKEN_VERIFICATION_REQUIRED');
  await expectStatus(await request('/auth/admin/verify','DELETE',undefined,cookie),204);
  await expectStatus(await issue(privileged),403,'ADMIN_VERIFICATION_REQUIRED');
  await expectStatus(await revoke(token.id),204);
});

test('profile password guesses share the account proof budget across sessions and endpoints', async t => {
  const {request, cookie, signIn, db, id} = await fixture(t);
  const other = await signIn();
  const change = (currentPassword:string, session=cookie) =>
    request('/profile/password','POST',{currentPassword,password},session);
  for (let n=0; n<5; n++) await expectStatus(await change('пароль по догадке '+n,n%2 ? cookie : other),401,'INVALID_CREDENTIALS');
  await expectStatus(await change(admin.password),429,'MFA_RATE_LIMITED');
  await expectStatus(await request('/auth/admin/verify','POST',{password:admin.password},other),429,'MFA_RATE_LIMITED');
  await db.pool.query("UPDATE mfa_attempt_budgets SET expires_at=now() WHERE bucket=$1",['password:'+id]);
  await expectStatus(await change(admin.password),204);
  await expectStatus(await request('/profile','GET',undefined,other),401);
});

test('background requests preserve idle expiry while foreground requests renew activity', async t => {
  const {request, cookie, db, id} = await fixture(t);
  await expectStatus(await request('/admin/security','PUT',{...settings,adminReauthMinutes:10},cookie),200);
  await expectStatus(await request('/auth/admin/verify','POST',{password:admin.password},cookie),204);
  const age = async (minutes:number) => (await db.pool.query<{stamp:Date}>(
    `UPDATE sessions SET last_seen_at=now()-$2*interval '1 minute' WHERE user_id=$1 RETURNING last_seen_at AS stamp`,[id,minutes],
  )).rows[0]!.stamp;
  const stamp = async () => (await db.pool.query<{stamp:Date}>(
    'SELECT last_seen_at AS stamp FROM sessions WHERE user_id=$1',[id],
  )).rows[0]!.stamp;
  const stale = await age(14);
  const verifiedUntil = async () => (await db.pool.query<{stamp:Date}>(
    'SELECT admin_verified_until AS stamp FROM sessions WHERE user_id=$1',[id],
  )).rows[0]!.stamp;
  const oldProof = await verifiedUntil();
  await expectStatus(await request('/admin/mail/queue/status','GET',undefined,cookie,{'x-taskcup-background':'1'}),200);
  assert.deepEqual(await stamp(),stale);
  assert.deepEqual(await verifiedUntil(),oldProof);
  await expectStatus(await request('/admin/mail/queue/status','GET',undefined,cookie),200);
  assert.ok(await stamp() > stale);
  assert.ok(await verifiedUntil() > oldProof);
  await age(16);
  await expectStatus(await request('/admin/mail/queue/status','GET',undefined,cookie,{'x-taskcup-background':'1'}),401);
});

test('session devices expose only allowlisted browser and OS families, client IP and time', async t => {
  const {request} = await fixture(t);
  const cases = [
    ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36','chrome','linux'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1','safari','iphone'],
    ['Unrecognised-private-user-agent','other','other'],
  ];
  for (const [agent,device,os] of cases) {
    const cookie = await cookieFrom(await request('/auth/login','POST',credentials,'',{'user-agent':agent!}));
    const list = await request('/profile/sessions','GET',undefined,cookie);
    await expectStatus(list,200);
    const {items} = await list.json() as {items:Array<{current:boolean; device:string;os:string;ip:string;lastSeenAt:string}>};
    const current = items.find(item=>item.current)!;
    assert.equal(current.device,device);
    assert.equal(current.os,os);
    assert.equal(current.ip,'127.0.0.1');
    assert.ok(Math.abs(Date.parse(current.lastSeenAt)-Date.now())<60_000);
    assert.ok(!JSON.stringify(current).includes('Unrecognised-private'));
  }
});

test('password policy rejects weak and reused passwords and keeps other devices signed out', async t => {
  const {request, cookie, signIn, login} = await fixture(t);
  const set = (body: object) => request('/admin/security', 'PUT', body, cookie);
  await expectStatus(await set({...settings, passwordMinLength: -1}), 400);
  await expectStatus(await set({...settings,passwordMinScore:3}), 200);
  const other = await signIn();
  const change = (currentPassword: string, replacement: string) =>
    request('/profile/password', 'POST', {currentPassword, password: replacement}, cookie);
  await expectStatus(await change(admin.password, 'короткий пароль'), 400, 'PASSWORD_POLICY');
  await expectStatus(await change(admin.password, 'passwordpasswordpassword'), 400, 'PASSWORD_POLICY');
  await expectStatus(await change(admin.password, password), 204);
  await expectStatus(await request('/profile', 'GET', undefined, other), 401);
  await expectStatus(await change(password, admin.password), 400, 'PASSWORD_REUSED');
  await expectStatus(await login({password}), 200);
});

test('session inventory supports scoped revocation, remember me, absolute duration and idle expiry', async t => {
  const {request, cookie, login, db, app} = await fixture(t);
  await expectStatus(await request('/admin/security', 'PUT', settings, cookie), 200);
  const absoluteCookie = await cookieFrom(await login());
  await db.pool.query("UPDATE sessions SET created_at=now()-interval '5 hours' WHERE token_hash=$1",
    [tokenHash(absoluteCookie.split('=')[1]!)]);
  await expectStatus(await request('/profile', 'GET', undefined, absoluteCookie), 401);
  const browser = await login();
  const browserCookie = await cookieFrom(browser);
  assert.doesNotMatch(browser.headers.get('set-cookie')!, /Max-Age/i);
  const remembered = await login({remember: true});
  const rememberedCookie = await cookieFrom(remembered);
  assert.match(remembered.headers.get('set-cookie')!, /Max-Age=777600/i);
  const res = await request('/profile/sessions', 'GET', undefined, browserCookie);
  await expectStatus(res, 200);
  const {items} = await res.json() as {items: Array<{id: string; current: boolean; device: string; expiresAt: string}>};
  const mine = items.find(item => item.current)!;
  assert.equal(mine.device, 'firefox');
  assert.ok(Date.parse(mine.expiresAt) - Date.now() < 4.01 * 3600000);
  await expectStatus(await request('/profile/sessions/garbage', 'DELETE', undefined, browserCookie), 400);
  await expectStatus(await request('/profile/sessions/' + randomUUID(), 'DELETE', undefined, browserCookie), 404);
  const {rows:[stale]} = await db.pool.query<{last_seen_at: Date}>(
    "UPDATE sessions SET last_seen_at=now()-interval '14 minutes' WHERE id=$1 RETURNING last_seen_at", [mine.id],
  );
  assert.ok(await app.get(AccessService).authenticate(browserCookie,false), 'passive socket check accepts the live session');
  const {rows:[passive]} = await db.pool.query<{last_seen_at: Date}>(
    'SELECT last_seen_at FROM sessions WHERE id=$1',[mine.id],
  );
  assert.deepEqual(passive, stale, 'passive socket activity does not renew idle timeout');
  await db.pool.query("UPDATE sessions SET last_seen_at=now()-interval '16 minutes' WHERE id=$1", [mine.id]);
  await expectStatus(await request('/profile', 'GET', undefined, browserCookie), 401);
  await expectStatus(await request('/profile/sessions/others', 'DELETE', undefined, rememberedCookie), 204);
  await expectStatus(await request('/profile', 'GET', undefined, cookie), 401);
  await expectStatus(await request('/profile', 'GET', undefined, rememberedCookie), 200);
});

test('administrative session revocation and forced password change require administrator access', async t => {
  const {request, cookie, signIn, id, db} = await fixture(t);
  await expectStatus(await request('/admin/security', 'PUT', settings, cookie), 200);
  const member = {email:'other@example.test',name:'Лев Воронов'};
  await db.pool.query('INSERT INTO users(email,name,password_hash) SELECT $1,$2,password_hash FROM users WHERE id=$3',
    [member.email,member.name,id]);
  const memberCookie = await signIn({email:member.email});
  await expectStatus(await request('/admin/security', 'GET', undefined, memberCookie), 403);
  const {rows:[memberSession]} = await db.pool.query<{id:string}>(
    'SELECT id FROM sessions WHERE token_hash=$1', [tokenHash(memberCookie.split('=')[1]!)],
  );
  const foreign = await request('/profile/sessions/' + memberSession!.id, 'DELETE', undefined, cookie);
  const missing = await request('/profile/sessions/' + randomUUID(), 'DELETE', undefined, cookie);
  assert.equal(foreign.status, 404);
  assert.equal(missing.status, 404);
  assert.deepEqual(await foreign.json(), await missing.json());
  await expectStatus(await request('/profile', 'GET', undefined, memberCookie), 200);
  const revoke = '/admin/security/users/' + id + '/sessions';
  const force = '/admin/security/users/' + id + '/force-password';
  await expectStatus(await request(revoke, 'DELETE', undefined, memberCookie), 403);
  await expectStatus(await request(force, 'POST', undefined, memberCookie), 403);
  await expectStatus(await request('/admin/security/users/' + randomUUID() + '/force-password', 'POST', undefined, cookie), 404);
  await expectStatus(await request(revoke, 'DELETE', undefined, cookie), 204);
  await expectStatus(await request('/profile', 'GET', undefined, cookie), 401);
  const next = await signIn();
  await expectStatus(await request(force, 'POST', undefined, next), 204);
  await expectStatus(await request('/profile', 'GET', undefined, next), 401);
  const limited = await request('/auth/login', 'POST', credentials);
  await expectStatus(limited, 200);
  assert.equal(limited.headers.get('set-cookie'), null);
  const data = await limited.json() as {step:string; ticket:string};
  assert.equal(data.step, 'password');
  await expectStatus(await request('/auth/password/renew', 'POST',
    {ticket:data.ticket,password:'короткий новый'}),400,'PASSWORD_POLICY');
  const attempts = await Promise.all([1,2].map(() =>
    request('/auth/password/renew', 'POST', {ticket:data.ticket,password})));
  assert.deepEqual(attempts.map(response => response.status).sort(), [204,404]);
  await cookieFrom(await request('/auth/login', 'POST', {...credentials,password}));
});

test('password expiry blocks session issue and administrative revocation cancels a pending renewal', async t => {
  const {request, cookie, login, id, db} = await fixture(t);
  await expectStatus(await request('/admin/security', 'PUT', {...settings,passwordMaxAgeDays:30}, cookie),200);
  await db.pool.query("UPDATE users SET password_changed_at=now()-interval '31 days' WHERE id=$1",[id]);
  const loginResult = await login();
  await expectStatus(loginResult, 200);
  assert.equal(loginResult.headers.get('set-cookie'),null);
  const {step,ticket} = await loginResult.json() as {step:string;ticket:string};
  assert.equal(step,'password');
  await expectStatus(await request('/admin/security/users/'+id+'/sessions','DELETE',undefined,cookie),204);
  await expectStatus(await request('/auth/password/renew','POST',{ticket,password}),404);
  const next = await login();
  await expectStatus(next,200);
  const renewal = await next.json() as {step:string;ticket:string};
  assert.equal(renewal.step,'password');
  await expectStatus(await request('/auth/password/renew','POST',{ticket:renewal.ticket,password}),204);
  await cookieFrom(await login({password}));
});

test('own token revocation never asks for re-verification and only administrators receive the system scope', async t => {
  const {request, cookie, db, id, signIn} = await fixture(t);
  const {rows:[member]} = await db.pool.query<{id:string;email:string}>(`INSERT INTO users(email,name,password_hash)
    SELECT 'logistics@example.test','Олег Сафронов',password_hash FROM users WHERE id=$1 RETURNING id,email`,[id]);
  const memberCookie = await signIn({email:member!.email});
  const read = {name:'Выгрузка отчётов по складу', scopes:['read']};
  const privileged = {name:'Полный доступ для миграции', scopes:['read','system:admin']};
  const issue = (body:object, session:string) => request('/profile/tokens','POST',body,session);
  const revoke = (tokenId:string, session:string) => request('/profile/tokens/'+tokenId,'DELETE',undefined,session);
  const issued = async (body:object, session:string) => {
    const res = await issue(body,session);
    await expectStatus(res,201);
    return await res.json() as {id:string;secret:string};
  };
  const adminRead = await issued(read,cookie);
  const adminSystem = await issued(privileged,cookie);
  const memberRead = await issued(read,memberCookie);
  await expectStatus(await issue(privileged,memberCookie),400,'TOKEN_SCOPE_FORBIDDEN');
  await expectStatus(await issue({...privileged,scopes:['system:admin']},memberCookie),400,'TOKEN_SCOPE_FORBIDDEN');
  const {rows:[legacy]} = await db.pool.query<{id:string}>(`INSERT INTO api_tokens(owner_id,name,scopes,expires_at,token_hash)
    VALUES($1,'Старый полный доступ',ARRAY['system:admin','read'],now()+interval '30 days',$2) RETURNING id`,
  [member!.id,tokenHash(randomUUID())]);
  await db.pool.query('UPDATE account_security_policy SET admin_reauth_minutes=10, token_verification=true');
  await expectStatus(await issue(read,cookie),403,'ADMIN_VERIFICATION_REQUIRED');
  await expectStatus(await issue(privileged,memberCookie),400,'TOKEN_SCOPE_FORBIDDEN');
  await expectStatus(await issue(read,memberCookie),403,'TOKEN_VERIFICATION_REQUIRED');
  await expectStatus(await revoke(adminRead.id,memberCookie),404,'NOT_FOUND');
  await expectStatus(await revoke('не-токен',memberCookie),400,'INVALID_INPUT');
  for (const [tokenId,session] of [[legacy!.id,memberCookie],[memberRead.id,memberCookie],[adminRead.id,cookie],[adminSystem.id,cookie]] as const)
    await expectStatus(await revoke(tokenId,session),204);
  await expectStatus(await revoke(adminSystem.id,cookie),404,'NOT_FOUND');
  await expectStatus(await request('/profile','GET',undefined,'',{authorization:'Bearer '+adminSystem.secret}),401);
  const {rows:[late]} = await db.pool.query<{id:string}>(`INSERT INTO api_tokens(owner_id,name,scopes,expires_at,token_hash)
    VALUES($1,'Ночная синхронизация',ARRAY['read'],now()+interval '30 days',$2) RETURNING id`,[id,tokenHash(randomUUID())]);
  await db.pool.query("UPDATE sessions SET expires_at=now()-interval '1 second'");
  await expectStatus(await revoke(late!.id,cookie),401,'UNAUTHENTICATED');
});

test('administrators reset their own two-step verification only from the profile', async t => {
  const {request, cookie, db, id, signIn} = await fixture(t);
  await db.pool.query('INSERT INTO mfa_totp(user_id,last_step) VALUES($1,0)',[id]);
  await db.pool.query('INSERT INTO mfa_recovery_codes(user_id,code_hash) VALUES($1,$2)',[id,tokenHash('1234-5678-ABCD-EF01')]);
  await db.pool.query('UPDATE sessions SET mfa_verified=true WHERE user_id=$1',[id]);
  await expectStatus(await request('/auth/admin/verify','POST',{password:admin.password},cookie),204);
  const self = await request('/admin/security/users/'+id+'/reset-mfa','POST',undefined,cookie);
  await expectStatus(self.clone(),409,'MFA_SELF_RESET');
  assert.match((await self.json() as {error:{message:string}}).error.message,/в профиле/i);
  const factors = async () => (await db.pool.query<{totp:number;codes:number}>(`SELECT
    (SELECT count(*)::int FROM mfa_totp WHERE user_id=$1) totp,
    (SELECT count(*)::int FROM mfa_recovery_codes WHERE user_id=$1) codes`,[id])).rows[0];
  assert.deepEqual(await factors(),{totp:1,codes:1});
  await expectStatus(await request('/profile','GET',undefined,cookie),200);
  const {rows:[deputy]} = await db.pool.query<{email:string}>(`INSERT INTO users(email,name,password_hash,sysadmin)
    SELECT 'deputy-admin@example.test','Павел Гордеев',password_hash,true FROM users WHERE id=$1 RETURNING email`,[id]);
  const deputyCookie = await signIn({email:deputy!.email});
  await expectStatus(await request('/auth/admin/verify','POST',{password:admin.password},deputyCookie),204);
  await expectStatus(await request('/admin/security/users/'+id+'/reset-mfa','POST',undefined,deputyCookie),204);
  assert.deepEqual(await factors(),{totp:0,codes:0});
  await expectStatus(await request('/profile','GET',undefined,cookie),401,'UNAUTHENTICATED');
});
