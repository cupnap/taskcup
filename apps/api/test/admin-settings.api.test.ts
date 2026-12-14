import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {test, type TestContext} from 'node:test';
import {issueFixture, rejected, response} from './issues-fixture';

async function localWebhook(t: TestContext) {
  const previous = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (previous === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = previous;
  });
  let event: {event: string; objects: unknown[]; actor: unknown} | undefined;
  const server = createServer((req,res) => {
    let body = '';
    req.setEncoding('utf8').on('data', data => {body += data;});
    req.on('end', () => {
      assert.match(String(req.headers['x-taskcup-signature']), /^t=\d+,v1=[a-f0-9]{64}$/);
      event = JSON.parse(body);
      res.writeHead(204).end();
    });
  });
  await new Promise<void>(done => server.listen(0,'127.0.0.1',done));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(done => server.close(() => done()));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {url:'http://127.0.0.1:' + address.port, async delivery() {
    const timeout = Date.now() + 5000;
    while (!event && Date.now() < timeout) await delay(30);
    assert.ok(event, 'Expected a signed webhook');
    return event;
  }};
}

const adminPath = '/admin/settings';
const publicPath = '/site/settings';
const banner = {audience: 'signed-in', message: 'Работы в воскресенье с 09:00 до 12:30.'} as const;

test('site defaults survive an upgrade and only a system administrator can edit them', async t => {
  const f = await issueFixture(t, undefined, undefined, {installation: 'unconfigured'});
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const before = await response<{name: string; language: string; timeZone: string; version: number}>(
    await f.request(f.admin, adminPath), 200);
  assert.equal(before.name, 'Taskcup');
  assert.equal(before.language, 'en');
  assert.equal(before.timeZone, 'UTC');
  await rejected(await f.request(f.member, adminPath), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, adminPath, 'PATCH', {version: before.version, name: 'Чужие настройки'}), 403, 'FORBIDDEN');
  for (const patch of [
    {timeZone: 'Europe/Null City'},
    {baseUrl: 'https://name:secret@example.test/'},
    {name: ' '.repeat(12)},
    {banner: {audience: 'everyone', message: 'a'.repeat(4001)}},
    {appearance: {accent: 'url(https://example.test)', logo: null, favicon: null}},
    {appearance: {accent: null, logo: 'data:image/png;base64,PHN2Zy8+', favicon: null}},
    {unknown: true},
  ]) await rejected(await f.request(f.admin, adminPath, 'PATCH', {version: before.version, ...patch}), 400, 'INVALID_INPUT');
  const title = 'Трекер ночной смены и международных перевозок';
  const logo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYQ8AAAAASUVORK5CYII=';
  const appearance = {logo, favicon: logo, accent: '#215A87'};
  const saved = await response<{version: number}>(await f.request(f.admin, adminPath, 'PATCH', {
    version: before.version, name: title, baseUrl: 'https://taskcup.example.test', language: 'en', timeZone: 'Europe/Athens', banner, appearance,
  }), 200);
  assert.equal(saved.version, before.version + 1);
  const publicSettings = await response<Record<string, unknown>>(await fetch(f.base + publicPath), 200);
  assert.equal(publicSettings.name, title);
  assert.equal(publicSettings.banner, null);
  assert.deepEqual(publicSettings.appearance, appearance);
  assert.equal(publicSettings.defaults, undefined);
  assert.equal(publicSettings.advanced, undefined);
  const memberSettings = await response<Record<string, unknown>>(await f.request(f.member, publicPath), 200);
  assert.deepEqual(memberSettings.banner, banner);
  const user = await response<{timeZone: string;timeZoneInherited:boolean}>(await f.request(f.member, '/profile'), 200);
  assert.equal(user.timeZone, 'Europe/Athens');
  assert.equal(user.timeZoneInherited, true);
  const profile = {name:'Ведущий Карандашей',language:'ru',theme:'system'};
  for (const [timeZone,expected] of [['Asia/Tokyo','Asia/Tokyo'],[null,'Europe/Athens']] as const) {
    const updated = await response<typeof user>(await f.request(f.member,'/profile','PATCH',{...profile,timeZone}),200);
    assert.equal(updated.timeZone, expected);
    assert.equal(updated.timeZoneInherited, timeZone === null);
  }
});

test('a concurrent change to the site settings commits one version, audit and event', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const before = await response<{version: number}>(await f.request(f.admin, adminPath), 200);
  const updates = await Promise.all([
    f.request(f.admin, adminPath, 'PATCH', {version: before.version, name: 'Трекер склада'}),
    f.request(f.admin, adminPath, 'PATCH', {version: before.version, banner}),
  ]);
  assert.deepEqual(updates.map(result => result.status).sort(), [200,409]);
  await rejected(updates.find(result => result.status === 409)!, 409, 'CONFLICT');
  const {rows: [event]} = await f.db.pool.query(
    "SELECT payload FROM outbox_events WHERE type='admin-settings.changed' ORDER BY position DESC");
  assert.deepEqual(event?.payload, {version: before.version + 1});
  const {rows: audit} = await f.db.pool.query(
    "SELECT actor_id,method FROM audit_entries WHERE action='admin-settings.manage' AND method='PATCH'");
  assert.deepEqual(audit, [{actor_id: f.admin.id, method: 'PATCH'}]);
});

test('site defaults reach new accounts while explicit preferences and earlier onboarding receipts survive', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE users SET sysadmin=true WHERE id=$1", [f.admin.id]);
  const path = '/profile/site-onboarding';
  const previousAccount = {email:'marina@example.test',name:'Марина Фомина'};
  const {url} = await response<{url:string}>(await f.request(f.admin,'/invites','POST',previousAccount),201);
  const password = 'Надёжный пароль Марина 38';
  await response(await f.request(f.admin,'/invites/accept','POST',{
    token:new URL(url).searchParams.get('token'),password,
  }),204);
  const signedIn = await f.request(f.admin,'/auth/login','POST',{email:previousAccount.email,password});
  const profile = await response<{id:string}>(signedIn,200);
  const cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!;
  const defaults = {emailFormat: 'text', notifyOwnChanges: true, shareByDefault: true};
  await response(await f.request(f.member, '/profile', 'PATCH', {language: 'ru'}), 200);
  const intro = {
    title: 'Добро пожаловать в команду', message: 'Откройте проекты, чтобы найти задачи своей смены.',
    link:'/projects', steps:[{title:'Передача смены',message:'Посмотрите памятку.',link:'https://guide.example.test/shift'}],
  };
  await rejected(await f.request(f.admin, adminPath, 'PATCH', {
    version:1, onboarding:{...intro, link:'//external.example.test/secret'},
  }),400,'INVALID_INPUT');
  const saved = await response<{version: number}>(await f.request(f.admin, adminPath, 'PATCH', {
    version: 1, language: 'en', timeZone: 'Pacific/Auckland', defaults, onboarding: intro, mode: 'public',
  }), 200);
  const newcomer = await f.user('Дарья Капустина');
  assert.equal(await response(await f.request({...profile,cookie},path),200), null);
  const getProfile = (user: typeof newcomer) => f.request(user, '/profile')
    .then(res => response<{language: string; languageInherited: boolean; timeZone: string}>(res, 200));
  assert.deepEqual(await getProfile(newcomer).then(({language,timeZone}) => ({language,timeZone})), {language:'en',timeZone:'Pacific/Auckland'});
  assert.equal((await getProfile(f.member)).language, 'ru');
  assert.equal((await getProfile(f.member)).languageInherited, false);
  assert.equal((await getProfile({...profile,cookie})).language, 'en');
  assert.equal((await response<{signup: string}>(await fetch(f.base + '/sso/discovery'), 200)).signup, 'public');
  const prefs = '/notifications/preferences';
  const preferences = await response<{muteOwnActions:boolean}>(await f.request(newcomer, prefs), 200);
  assert.equal(preferences.muteOwnActions, false);
  await response(await f.request(newcomer, prefs, 'PUT', {...preferences,muteOwnActions:true}), 200);
  assert.equal((await response<{muteOwnActions:boolean}>(await f.request(newcomer, prefs), 200)).muteOwnActions, true);
  const {version,...prompt} = await response<typeof intro & {version:number}>(await f.request(newcomer, path), 200);
  assert.deepEqual(prompt, intro);
  await rejected(await f.request(newcomer, path, 'PUT', {version:'1'}), 400, 'INVALID_INPUT');
  const revision = await response<{version:number}>(await f.request(f.admin, adminPath, 'PATCH', {
    version: saved.version, onboarding: {...intro, message:'Проверьте расписание второй смены.'}, mode: 'private',
  }), 200);
  assert.ok(revision.version > saved.version);
  await rejected(await f.request(newcomer, path, 'PUT', {version}), 409, 'CONFLICT');
  const revised = await response<{version:number;message:string}>(await f.request(newcomer, path), 200);
  assert.equal(revised.message, 'Проверьте расписание второй смены.');
  await response(await f.request(newcomer, path, 'PUT', {version: revised.version}), 204);
  await response(await f.request(newcomer, path, 'PUT', {version: revised.version}), 204);
  assert.equal(await response(await f.request(newcomer, path), 200), null);
  await response(await f.request(f.admin, adminPath, 'PATCH', {
    version: revision.version, onboarding: {...intro,title:'Новый выпуск памятки'},
  }),200);
  assert.equal(await response(await f.request(newcomer,path),200), null);
  assert.equal((await response<{signup: string}>(await fetch(f.base + '/sso/discovery'), 200)).signup, 'closed');
});

test('admin settings webhooks emit the committed revision through system subscriptions only', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const receive = await localWebhook(t);
  const event = 'admin-settings.changed';
  await rejected(await f.request(f.admin, '/projects/' + f.main.id + '/webhooks', 'POST', {
    name: 'Недопустимая подписка на настройки', url: receive.url, events: [event],
  }), 400, 'WEBHOOK_EVENT_SCOPE');
  await response(await f.request(f.admin, '/admin/webhooks', 'POST', {
    name: 'Настройки инстанса', url: receive.url, events:[event],
  }), 201);
  const commit = await response<{version: number}>(await f.request(f.admin, adminPath, 'PATCH', {
    version: 1, banner: {audience: 'everyone', message: 'Объявление о недоступности склада № 12.'},
  }), 200);
  const eventBody = await receive.delivery();
  assert.equal(eventBody.event, event);
  assert.deepEqual(eventBody.objects, [{kind:'site-settings',version:commit.version}]);
  assert.equal(eventBody.actor, null);
});

test('API credentials need system administration scope and the published contract describes the site settings', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  async function token(scopes: string[]) {
    return (await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
      name:'Обновление параметров трекера',scopes,
    }),201)).secret;
  }
  const reader = await token(['read']);
  await rejected(await fetch(f.base + adminPath,{headers:{authorization:'Bearer '+reader}}),403,'FORBIDDEN');
  const sysadmin = await token(['system:admin']);
  const headers = {authorization:'Bearer '+sysadmin,'content-type':'application/json'};
  const initial = await response<{version:number}>(await fetch(f.base + adminPath,{headers}),200);
  const saved = await response<{version:number}>(await fetch(f.base + adminPath,{
    method:'PATCH',headers,body:JSON.stringify({version:initial.version,name:'Трекер диспетчерской службы'}),
  }),200);
  assert.equal(saved.version, initial.version + 1);
  const spec = await response<{paths:Record<string,Record<string,unknown>>}>(
    await f.request(f.admin,'/openapi.json'),200);
  assert.ok(spec.paths['/admin/settings']?.patch);
  assert.ok(spec.paths['/site/settings']?.get);
});

test('new dashboards and filters use the internal sharing default unless the author chooses private', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await response(await f.request(f.admin,adminPath,'PATCH',{
    version:1,defaults:{shareByDefault:true,notifyOwnChanges:false,emailFormat:'html'},
  }),200);
  for (const [path, input] of [['/dashboards',{}],['/query/filters',{q:'project = SHIP'}]] as const) {
    const created = await response<{id:string;share:{kind:string}}>(await f.request(f.member,path,'POST',{
      ...input,name:'Операции ночной смены',
    }),201);
    assert.equal(created.share.kind,'all');
    await response(await f.request(f.outsider,path + '/' + created.id),200);
    const chosen = await response<typeof created>(await f.request(f.member,path,'POST',{
      ...input,name:'Личные заметки по отгрузке',share:{kind:'private'},
    }),201);
    assert.equal(chosen.share.kind,'private');
    await rejected(await f.request(f.outsider,path + '/' + chosen.id),404,'NOT_FOUND');
  }
});
