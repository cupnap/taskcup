import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import type {LookupAddress} from 'node:dns';
import http, {createServer, type IncomingMessage, type RequestListener, type ServerResponse} from 'node:http';
import {syncBuiltinESMExports} from 'node:module';
import type {AddressInfo} from 'node:net';
import {test, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Client} from 'pg';
import {LinkPreviewQueue} from '../src/modules/links/preview-queue';
import {issueFixture, rejected, response} from './issues-fixture';

type Preview = {title: string | null; description: string | null; siteName: string | null};
type Link = {id: string; version: number; preview: Preview | null};
type Issue = {id: string; key: string};
type Settings = {internalHosts: string[]; fetchesPerMinute: number | null; version: number};

const page = (title: string, head = '') => '<!doctype html><html><head><title>' + title + '</title>' +
  '<meta property="og:description" content="Порядок приёмки и выдачи грузов">' + head + '</head><body>x</body></html>';

const stubs = new WeakMap<TestContext, string[]>();
const hostPort = (origin: string) => new URL(origin).host;

async function listen(t: TestContext, host: string, handler: RequestListener, port = 0) {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const origin = `http://${host}:${(server.address() as AddressInfo).port}`;
  stubs.set(t, [...stubs.get(t) ?? [], hostPort(origin)]);
  return origin;
}

// The administrator opened the whole loopback network for Git, as the probe did with OUTBOUND_ALLOWLIST.
// 127.0.0.1 plays a public site through the explicit preview list (each stub port listed, as previews use only
// ports 80 and 443 otherwise); 127.0.0.2 is an internal service.
async function fixture(t: TestContext, settings: Partial<Settings> = {}) {
  const f = await issueFixture(t);
  const previous = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.0/8';
  t.after(() => {
    if (previous === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = previous;
  });
  await f.db.pool.query("UPDATE policy_settings SET outgoing_domains='{}'");
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const current = await f.request(f.admin, '/admin/links/previews');
  const version = current.ok ? (await current.json() as Settings).version : 1;
  const saved = await f.request(f.admin, '/admin/links/previews', 'PUT',
    {internalHosts: (stubs.get(t) ?? []).filter(entry => entry.startsWith('127.0.0.1:')), fetchesPerMinute: null, ...settings, version});
  const issue = async (title: string) => response<Issue>(await f.request(f.member, f.list, 'POST', {title}), 201);
  const link = async (key: string, url: string, title = 'Инструкция склада', person = f.member) => response<Link>(
    await f.request(person, '/issues/' + key + '/external-links', 'POST', {title, url, kind: 'page', display: 'card'}), 201);
  const read = async (key: string, id: string) =>
    (await response<Link>(await f.request(f.viewer, '/issues/' + key + '/external-links/' + id), 200)).preview;
  return {...f, settingsStatus: saved.status, issue, link, read};
}

async function until<T>(check: () => Promise<T | undefined>, ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw Error('Preview condition was not reached');
    await delay(50);
  }
}

function html(res: ServerResponse, body: string, maxAge = 600) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'max-age=' + maxAge);
  res.end(body);
}

test('a member cannot read an internal host opened for Git through link previews, redirects or oEmbed', async t => {
  const internalHits: string[] = [];
  const internal = await listen(t, '127.0.0.2', (req, res) => {
    internalHits.push(req.url!);
    html(res, page('ВНУТРЕННЕЕ: регламент ротации паролей', '<meta property="og:description" content="DB_PASSWORD=hunter2">'));
  });
  const site = await listen(t, '127.0.0.1', (req: IncomingMessage, res) => {
    if (req.url === '/moved') return res.writeHead(302, {location: internal + '/runbook'}).end();
    if (req.url === '/oembed.json') return res.writeHead(302, {location: internal + '/oembed.json'}).end();
    if (req.url === '/handbook') return html(res, page('Открытый справочник склада',
      '<link rel="alternate" type="application/json+oembed" href="/oembed.json">'));
    html(res, page('Контрольная страница'));
  });
  const f = await fixture(t);
  const {key} = await f.issue('Проверить регламент ворот');
  const direct = await f.link(key, internal + '/runbook?id=42');
  const moved = await f.link(key, site + '/moved');
  const handbook = await f.link(key, site + '/handbook');
  const control = await f.link(key, site + '/control');
  await until(async () => (await f.read(key, control.id)) ?? undefined);
  await delay(300);
  assert.deepEqual(internalHits, []);
  assert.equal(await f.read(key, direct.id), null);
  assert.equal(await f.read(key, moved.id), null);
  assert.deepEqual(await f.read(key, handbook.id),
    {title: 'Открытый справочник склада', description: 'Порядок приёмки и выдачи грузов', siteName: null});
  assert.deepEqual(internalHits, []);
  assert.equal(f.settingsStatus, 200);
});

test('previews reject unlisted addresses and check fresh DNS answers on every hop', async t => {
  const internal = '127.0.0.2';
  const listed = '127.0.0.1';
  const internalHits: string[] = [];
  const directUrls = [
    'http://' + internal + '/wiki', 'http://' + internal + ':80/wiki',
    'http://127.2/wiki', 'http://2130706434/wiki', 'http://0177.0.0.2/wiki', 'http://0x7f000002/wiki',
    'http://127.000.000.002/wiki', 'http://127.0.0.2./wiki', 'http://localhost/wiki',
    'http://[::1]/wiki', 'http://[::ffff:127.0.0.2]/wiki', 'http://[::ffff:7f00:2]/wiki',
    'http://[0:0:0:0:0:ffff:127.0.0.2]/wiki', 'http://[::127.0.0.2]/wiki', 'http://[64:ff9b::7f00:2]/wiki',
    'http://0.0.0.0/wiki', 'http://169.254.169.254/wiki', 'http://[fd00:ec2::254]/wiki', 'http://100.100.100.200/wiki',
  ];
  await listen(t, internal, (req, res) => {
    internalHits.push(req.url!);
    html(res, page('Внутренний регламент'));
  }, 80);
  const site = await listen(t, listed, (req, res) => {
    const redirect = /^\/redirect\/(\d+)$/.exec(req.url!);
    if (redirect) return res.writeHead(302, {location: directUrls[Number(redirect[1])]!}).end();
    if (req.url === '/recheck') return res.writeHead(302, {location: '/destination'}).end();
    if (req.url === '/landing') return html(res, page('Открытая инструкция',
      '<link rel="alternate" type="application/json+oembed" href="/oembed.json">'));
    html(res, page('Контрольный справочник'));
  }, 80);
  const calls = new Map<string, number>();
  const address = (address: string, family = 4) => ({address, family});
  const publicAnswer = address(listed);
  const privateAnswer = address(internal);
  const changing = (n: number) => [n === 1 ? publicAnswer : privateAnswer];
  const answers = new Map<string, (count: number) => LookupAddress[]>([
    ['redirect.test', changing], ['metadata.test', changing],
    ['mixed.test', () => [publicAnswer, privateAnswer]], ['reverse.test', () => [privateAnswer, publicAnswer]],
    ['mapped.test', () => [address('::ffff:127.0.0.2', 6)]], ['localhost', () => [privateAnswer]],
  ]);
  const lookup = t.mock.method(dns, 'lookup', async (hostname: string) => {
    const answer = answers.get(hostname);
    assert.ok(answer, 'only test hostnames are resolved');
    const count = (calls.get(hostname) ?? 0) + 1;
    calls.set(hostname, count);
    return answer(count);
  });
  syncBuiltinESMExports();
  t.after(() => {
    lookup.mock.restore();
    syncBuiltinESMExports();
  });
  // Keep the entire fixture local even if a future regression admits a special-purpose address.
  const otherDestinations: string[] = [];
  t.mock.method(http, 'request', new Proxy(http.request, {
    apply(request, receiver, args) {
      const {hostname} = args[0];
      if (hostname !== listed && hostname !== internal) {
        otherDestinations.push(hostname);
        throw Error('Preview attempted a connection outside its fixtures');
      }
      return Reflect.apply(request, receiver, args);
    },
  }));
  const f = await fixture(t, {internalHosts: [listed]});
  const {key} = await f.issue('Адреса справочника приёмки');
  for (const authority of ['reader@', 'reader:password@', '127.0.0.1:80@']) {
    await rejected(await f.request(f.member, '/issues/' + key + '/external-links', 'POST', {
      title: 'Документация', url: 'http://' + authority + internal + '/wiki', kind: 'page', display: 'card',
    }), 400, 'INVALID_INPUT');
  }
  const redirects = directUrls.map((_, index) => site + '/redirect/' + index);
  const blocked = [...directUrls, ...redirects, 'http://redirect.test/recheck',
    'http://mixed.test/wiki', 'http://reverse.test/wiki', 'http://mapped.test/wiki', 'https://127.0.0.1:80/wiki'];
  const links: Link[] = [];
  for (const url of blocked) links.push(await f.link(key, url));
  const metadata = await f.link(key, 'http://metadata.test/landing');
  const control = await f.link(key, site + '/control');
  await until(async () => (await f.db.pool.query('SELECT FROM link_preview_jobs')).rowCount === 0 || undefined, 30_000);
  assert.deepEqual(internalHits, []);
  assert.deepEqual(otherDestinations, []);
  assert.equal(calls.get('redirect.test'), 2);
  assert.equal(calls.get('metadata.test'), 2);
  assert.equal((await f.read(key, control.id))?.title, 'Контрольный справочник');
  assert.equal((await f.read(key, metadata.id))?.title, 'Открытая инструкция');
  for (const [index, link] of links.entries()) assert.equal(await f.read(key, link.id), null, blocked[index]);
});

test('preview settings start with no internal hosts and a protective budget, for system administrators only', async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.admin, '/admin/links/previews'), 403);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  assert.deepEqual(await response(await f.request(f.admin, '/admin/links/previews'), 200),
    {internalHosts: [], fetchesPerMinute: 120, version: 1});
});

test('only an internal host the administrator lists for previews is fetched', async t => {
  let hits = 0;
  const internal = await listen(t, '127.0.0.2', (_req, res) => {
    hits++;
    html(res, page('Внутренняя вики: дежурства'));
  });
  const f = await fixture(t, {internalHosts: [hostPort(internal)]});
  const {key} = await f.issue('Дежурства недели');
  const link = await f.link(key, internal + '/duty');
  assert.equal((await until(async () => (await f.read(key, link.id)) ?? undefined)).title, 'Внутренняя вики: дежурства');
  assert.equal(hits, 1);
  await response(await f.request(f.member, '/admin/links/previews'), 403);
  await response(await f.request(f.admin, '/admin/links/previews', 'PUT',
    {internalHosts: ['127.0.0.1', 'не адрес'], fetchesPerMinute: null, version: 2}), 400);
  await response(await f.request(f.admin, '/admin/links/previews', 'PUT',
    {internalHosts: ['127.0.0.1'], fetchesPerMinute: null, version: 1}), 409);
  const {rows: [audited]} = await f.db.pool.query<{count: number}>(
    "SELECT count(*)::int AS count FROM audit_entries WHERE action='links.previews.manage' AND actor_id=$1", [f.admin.id]);
  assert.ok(audited!.count >= 1);
});

test('twenty links to one page share one fetch and refresh only when someone views an expired preview', async t => {
  const urls: string[] = [];
  let release: (() => void) | undefined;
  const site = await listen(t, '127.0.0.1', (req, res) => {
    urls.push(req.url!);
    const answer = () => html(res, page('Справочник смены ' + urls.length), 2);
    // The first answer waits until every link exists, so the shared cache cannot expire in between.
    if (urls.length === 1) release = answer;
    else answer();
  });
  const f = await fixture(t);
  const links: {key: string; id: string}[] = [];
  for (let n = 0; n < 4; n++) {
    const {key} = await f.issue('Приёмка партии №' + (n + 1));
    for (let m = 0; m < 5; m++) {
      const {id} = await f.link(key, site + '/handbook?id=7&utm_source=mail&token=личный-' + n + m + '#раздел-' + m);
      links.push({key, id});
    }
  }
  (await until(async () => release))();
  await until(async () => {
    const previews = await Promise.all(links.map(({key, id}) => f.read(key, id)));
    return previews.every(preview => preview?.title === 'Справочник смены 1') || undefined;
  });
  assert.deepEqual(urls, ['/handbook?id=7']);
  await delay(3500);
  assert.equal(urls.length, 1);
  const [first] = links;
  await until(async () => (await f.read(first!.key, first!.id))?.title === 'Справочник смены 2' || undefined);
  assert.equal(urls.length, 2);
});

test('the administrator limit defers preview fetches beyond the budget instead of dropping them', async t => {
  const urls: string[] = [];
  const site = await listen(t, '127.0.0.1', (req, res) => {
    urls.push(req.url!);
    html(res, page('Раздел ' + req.url));
  });
  const f = await fixture(t, {fetchesPerMinute: 2});
  const {key} = await f.issue('Разделы справочника');
  const links = [];
  for (const section of ['/a', '/b', '/c', '/d']) links.push(await f.link(key, site + section));
  await until(async () => urls.length >= 2 || undefined);
  await delay(1500);
  assert.equal(urls.length, 2);
  const previews = await Promise.all(links.map(link => f.read(key, link.id)));
  assert.equal(previews.filter(Boolean).length, 2);
  const {rows: [queued]} = await f.db.pool.query<{count: number}>('SELECT count(*)::int AS count FROM link_preview_jobs');
  assert.equal(queued!.count, 2);
});

test('concurrent preview workers share one request budget across projects', async t => {
  const hits: string[] = [];
  const site = await listen(t, '127.0.0.1', (req, res) => {
    hits.push(req.url!);
    html(res, page('Раздел справочника ' + req.url));
  });
  const f = await fixture(t, {fetchesPerMinute: 3});
  const issueKeys = [];
  for (const projectKey of ['PRA', 'PRB', 'PRC']) {
    const project = await f.project(projectKey);
    await f.db.pool.query(
      "INSERT INTO project_members VALUES($1,$2,'member'),($1,$3,'viewer')", [project.id, f.member.id, f.viewer.id]);
    const issue = await response<Issue>(await f.request(f.member, '/projects/' + project.id + '/issues', 'POST', {
      title: 'Приёмка на терминале ' + projectKey,
    }), 201);
    issueKeys.push(issue.key);
  }
  const links = await Promise.all(issueKeys.flatMap(key => [1, 2, 3].map(async section => ({
    key, link: await f.link(key, site + '/' + key + '/section-' + section),
  }))));
  await until(async () => {
    const {rows: [state]} = await f.db.pool.query<{queued: number; deferred: boolean}>(`
      SELECT count(*)::int AS queued, bool_or(ready_at>statement_timestamp()) AS deferred FROM link_preview_jobs`);
    return state?.queued === 6 && state.deferred || undefined;
  });
  assert.equal(hits.length, 3);
  assert.equal(new Set(hits).size, 3);
  const {rows: [budget]} = await f.db.pool.query<{used: number}>('SELECT used FROM link_preview_budget');
  assert.equal(budget?.used, 3);
  const previews = await Promise.all(links.map(({key, link}) => f.read(key, link.id)));
  assert.equal(previews.filter(Boolean).length, 3);
});

test('a preview stays and refreshes after its author signs out or loses the token', async t => {
  let served = 0;
  const site = await listen(t, '127.0.0.1', (req, res) => {
    served++;
    html(res, page('Регламент приёмки, редакция ' + served + ' ' + req.url), 2);
  });
  const f = await fixture(t);
  const {key} = await f.issue('Проба ухода автора');
  const token = await response<{id: string; secret: string}>(await f.request(f.member, '/profile/tokens', 'POST', {
    name: 'Интеграция приёмки', scopes: ['write'],
  }), 201);
  const viaToken = await response<Link>(await fetch(f.base + '/issues/' + key + '/external-links', {
    method: 'POST', headers: {authorization: 'Bearer ' + token.secret, 'content-type': 'application/json'},
    body: JSON.stringify({title: 'Регламент', url: site + '/token', kind: 'page', display: 'card'}),
  }), 201);
  const viaSession = await f.link(key, site + '/session');
  await until(async () => (await f.read(key, viaToken.id)) && (await f.read(key, viaSession.id)) ? true : undefined);
  await response(await f.request(f.member, '/profile/tokens/' + token.id, 'DELETE'), 204);
  await response(await f.request(f.member, '/auth/logout', 'POST'), 204);
  const before = served;
  await delay(2200);
  const edition = (preview: Preview | null) => Number(/редакция (\d+)/.exec(preview?.title ?? '')?.[1] ?? 0);
  const refreshed = await until(async () => {
    const previews = [await f.read(key, viaToken.id), await f.read(key, viaSession.id)];
    return previews.every(preview => edition(preview) > before) ? previews : undefined;
  });
  assert.match(refreshed[0]!.title!, / \/token$/);
  assert.match(refreshed[1]!.title!, / \/session$/);
});

test('previews keep the identifying query of the page and drop secret parameters', async t => {
  const urls: string[] = [];
  const site = await listen(t, '127.0.0.1', (req, res) => {
    urls.push(req.url!);
    html(res, page('Страница ' + decodeURIComponent(req.url!)));
  });
  const f = await fixture(t);
  const {key} = await f.issue('Ссылки с параметрами');
  const runbook = await f.link(key, site + '/runbook?id=42&token=s3cr3t&sig=abc&utm_source=mail');
  const video = await f.link(key, site + '/watch?v=dQw4w9WgXcQ&access_token=zzz&password=p4ss&t=magic7&p=hunter2');
  const search = await f.link(key, site + '/search?q=накладная&key=k3y&signature=x9');
  const titles = await until(async () => {
    const previews = await Promise.all([runbook, video, search].map(link => f.read(key, link.id)));
    return previews.every(Boolean) ? previews.map(preview => preview!.title) : undefined;
  });
  assert.deepEqual(titles, ['Страница /runbook?id=42', 'Страница /watch?v=dQw4w9WgXcQ', 'Страница /search?q=накладная']);
  assert.doesNotMatch(urls.join(' '), /token|sig|access|password|p4ss|k3y|signature|utm|magic7|hunter2/);
});

test('a preview list change during a fetch keeps the internal page out of the cache', async t => {
  let hits = 0;
  let release: (() => void) | undefined;
  const internal = await listen(t, '127.0.0.2', (_req, res) => {
    hits++;
    release = () => html(res, page('Внутренняя вики: пароли стенда'));
  });
  const f = await fixture(t, {internalHosts: [hostPort(internal)]});
  const {key} = await f.issue('Смена списка во время загрузки');
  const link = await f.link(key, internal + '/stand');
  const finish = await until(async () => release);
  const current = await response<Settings>(await f.request(f.admin, '/admin/links/previews'), 200);
  await response(await f.request(f.admin, '/admin/links/previews', 'PUT',
    {internalHosts: [], fetchesPerMinute: null, version: current.version}), 200);
  finish();
  await until(async () => {
    const {rowCount} = await f.db.pool.query('SELECT 1 FROM link_preview_jobs');
    return rowCount === 0 || undefined;
  });
  assert.equal(await f.read(key, link.id), null);
  assert.equal(hits, 1);
});

test('odd metadata, long addresses, legacy encodings and revalidated pages do not stall previews', async t => {
  const cp1251 = Buffer.from([0xd1, 0xea, 0xeb, 0xe0, 0xe4, 0x20, 0xab, 0xc2, 0xee, 0xf1, 0xf2, 0xee, 0xea, 0xbb]);
  const site = await listen(t, '127.0.0.1', (req, res) => {
    if (req.url === '/odd.json') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Age', '1.1');
      return res.end('{"type":"rich","version":"1.0","title":"\\udc00Склад «Север»","provider_name":"Вики"}');
    }
    if (req.url === '/odd') return html(res, page('Запасной заголовок',
      '<link rel="alternate" type="application/json+oembed" href="/odd.json">'));
    if (req.url === '/legacy') {
      res.setHeader('Content-Type', 'text/html; charset=windows-1251');
      return res.end(Buffer.concat([Buffer.from('<html><head><title>'), cp1251, Buffer.from('</title></head></html>')]));
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'max-age=0, private, must-revalidate');
    res.setHeader('Vary', 'Cookie, Accept-Encoding');
    res.end(page('Пулл-реквест №42: приёмка'));
  });
  const f = await fixture(t);
  const {key} = await f.issue('Разные страницы');
  const odd = await f.link(key, site + '/odd');
  const long = await f.link(key, site + '/' + '中'.repeat(2000));
  const legacy = await f.link(key, site + '/legacy');
  const revalidated = await f.link(key, site + '/pull/42');
  const titles = await until(async () => {
    const previews = await Promise.all([odd, legacy, revalidated].map(link => f.read(key, link.id)));
    return previews.every(Boolean) ? previews.map(preview => preview!.title) : undefined;
  });
  assert.deepEqual(titles, ['Склад «Север»', 'Склад «Восток»', 'Пулл-реквест №42: приёмка']);
  assert.equal(await f.read(key, long.id), null);
});

test('previews bound large bodies, slow responses and invalid HTTP metadata', async t => {
  const previous = process.env.OUTBOUND_TIMEOUT_MS;
  process.env.OUTBOUND_TIMEOUT_MS = '1000';
  t.after(() => {
    if (previous === undefined) delete process.env.OUTBOUND_TIMEOUT_MS;
    else process.env.OUTBOUND_TIMEOUT_MS = previous;
  });
  const hits: string[] = [];
  const site = await listen(t, '127.0.0.1', (req, res) => {
    hits.push(req.url!);
    if (req.url === '/large') {
      return html(res, '<html><head><title>Журнал приёмки</title></head><body>' + 'x'.repeat(5 * 1024 * 1024) + '</body></html>');
    }
    if (req.url === '/slow') {
      res.writeHead(200, {'Content-Type': 'text/html'});
      const timer = setInterval(() => res.write('<'), 50);
      res.on('close', () => clearInterval(timer));
      return;
    }
    if (req.url === '/pending') return;
    if (req.url === '/headers') {
      res.writeHead(200, {'Content-Type': 'text/html', 'X-Long-Header': 'x'.repeat(40_000)});
      return res.end(page('Недопустимый заголовок'));
    }
    if (req.url === '/incomplete') {
      res.writeHead(200, {'Content-Type': 'text/html', 'Content-Length': '104857600', Connection: 'close'});
      return res.end(page('Незавершённый ответ'));
    }
    html(res, page('Рабочая инструкция'));
  });
  const f = await fixture(t);
  const {key} = await f.issue('Открыть инструкции после сбоя сервера');
  const paths = ['/large', '/slow', '/pending', '/headers', '/incomplete', '/ok'];
  const links: Link[] = [];
  for (const path of paths) links.push(await f.link(key, site + path));
  await until(async () => (await f.db.pool.query('SELECT FROM link_preview_jobs')).rowCount === 0 || undefined, 30_000);
  assert.deepEqual([...new Set(hits)].sort(), [...paths].sort());
  const previews = await Promise.all(links.map(link => f.read(key, link.id)));
  assert.deepEqual(previews.map(preview => preview?.title ?? null),
    ['Журнал приёмки', null, null, null, null, 'Рабочая инструкция']);
});

test('a budget of one request resumes a preview after a redirect in the next window', async t => {
  const hits: string[] = [];
  const site = await listen(t, '127.0.0.1', (req, res) => {
    hits.push(req.url!);
    if (req.url === '/old') return res.writeHead(301, {location: '/new'}).end();
    html(res, page('Регламент приёмки'));
  });
  const f = await fixture(t, {fetchesPerMinute: 1});
  const {key} = await f.issue('Перенесённый регламент');
  await f.db.pool.query("UPDATE link_preview_budget SET window_start=clock_timestamp()-interval '56 seconds'");
  const link = await f.link(key, site + '/old');
  await until(async () => hits.length > 0 || undefined);
  assert.deepEqual(hits, ['/old']);
  const {rows: [before]} = await f.db.pool.query<{used: number}>('SELECT used FROM link_preview_budget');
  assert.equal(before!.used, 1);
  await until(async () => hits.length >= 2 || undefined, 9000);
  assert.deepEqual(hits, ['/old', '/new'], 'the new window requests the next hop');
  assert.equal((await until(async () => (await f.read(key, link.id)) ?? undefined)).title, 'Регламент приёмки');
});

test('a budget of two requests resumes at oEmbed after the first window and a worker restart', async t => {
  const hits: string[] = [];
  const site = await listen(t, '127.0.0.1', (req, res) => {
    hits.push(req.url!);
    if (req.url === '/manifest') return res.writeHead(302, {location: '/manifest/current'}).end();
    if (req.url!.endsWith('.json')) {
      res.setHeader('Content-Type', 'application/json');
      return res.end('{"type":"rich","version":"1.0","title":"Накладная №42"}');
    }
    html(res, page('Страница накладной', '<link rel="alternate" type="application/json+oembed" href="/manifest.json">'));
  });
  const f = await fixture(t, {fetchesPerMinute: 2});
  const {key} = await f.issue('Бюджет исходящих запросов');
  await f.db.pool.query("UPDATE link_preview_budget SET window_start=clock_timestamp()-interval '56 seconds'");
  const link = await f.link(key, site + '/manifest');
  await until(async () => hits.length >= 2 || undefined);
  assert.deepEqual(hits, ['/manifest', '/manifest/current']);
  const {rows: [before]} = await f.db.pool.query<{used: number}>('SELECT used FROM link_preview_budget');
  assert.equal(before!.used, 2);
  await until(async () => (await f.db.pool.query(
    'SELECT FROM link_preview_jobs WHERE ready_at>clock_timestamp() AND attempts=0')).rowCount === 1 || undefined);
  await f.app.get(LinkPreviewQueue).onModuleDestroy();
  const restarted = new LinkPreviewQueue(f.db);
  restarted.onApplicationBootstrap();
  t.after(() => restarted.onModuleDestroy());
  await until(async () => hits.length >= 3 || undefined, 9000);
  assert.deepEqual(hits, ['/manifest', '/manifest/current', '/manifest.json'], 'only oEmbed needs the next window');
  assert.deepEqual(await until(async () => (await f.read(key, link.id)) ?? undefined),
    {title: 'Накладная №42', description: 'Порядок приёмки и выдачи грузов', siteName: null});
});

async function discoverWithBudget(t: TestContext, title: string) {
  const hits: string[] = [];
  const site = await listen(t, '127.0.0.2', (req, res) => {
    hits.push(req.url!);
    if (req.url === '/guide.json') return res.writeHead(404).end();
    html(res, page(title, '<link rel="alternate" type="application/json+oembed" href="/guide.json">'), 30);
  });
  const f = await fixture(t, {internalHosts: [hostPort(site)], fetchesPerMinute: 1});
  const {key} = await f.issue('Превью руководства склада');
  const link = await f.link(key, site + '/guide');
  return {...f, key, link, hits};
}

async function pausedDiscovery(t: TestContext, title: string) {
  const f = await discoverWithBudget(t, title);
  await until(async () => (await f.db.pool.query(
    "SELECT FROM link_preview_jobs WHERE ready_at>clock_timestamp() AND checkpoint #>> '{progress,next,preview,title}'=$1",
    [title])).rowCount === 1 || undefined);
  assert.deepEqual(f.hits, ['/guide']);
  return f;
}

async function resumeDiscovery(t: TestContext, f: Awaited<ReturnType<typeof pausedDiscovery>>) {
  await f.app.get(LinkPreviewQueue).onModuleDestroy();
  await f.db.pool.query("UPDATE link_preview_budget SET window_start=clock_timestamp()-interval '1 minute'");
  await f.db.pool.query('UPDATE link_preview_jobs SET ready_at=clock_timestamp()');
  await f.db.pool.query('UPDATE link_preview_owners SET next_ready_at=clock_timestamp()');
  const restarted = new LinkPreviewQueue(f.db);
  restarted.onApplicationBootstrap();
  t.after(() => restarted.onModuleDestroy());
  await until(async () => (await f.db.pool.query('SELECT FROM link_preview_jobs')).rowCount === 0 || undefined);
}

test('a budget-paused preview keeps the page title when oEmbed returns 404 after max-age', async t => {
  const title = 'Регламент приёмки №42';
  const f = await pausedDiscovery(t, title);
  // Advance the stored freshness deadline past the current time without waiting a minute.
  await f.db.pool.query(`UPDATE link_preview_jobs SET checkpoint=jsonb_set(
    checkpoint,'{progress,next,expiresAt}',to_jsonb($1::bigint))`, [Date.now() - 30_000]);
  await resumeDiscovery(t, f);
  assert.deepEqual(f.hits, ['/guide', '/guide.json']);
  assert.equal((await f.read(f.key, f.link.id))?.title, title);
});

async function revokeDiscovery(f: Awaited<ReturnType<typeof discoverWithBudget>>) {
  const current = await response<Settings>(await f.request(f.admin, '/admin/links/previews'), 200);
  await response(await f.request(f.admin, '/admin/links/previews', 'PUT',
    {internalHosts: [], fetchesPerMinute: 1, version: current.version}), 200);
}

test('revoking an internal preview host erases a paused oEmbed checkpoint before the next window', async t => {
  const f = await pausedDiscovery(t, 'Внутренний регламент склада');
  await revokeDiscovery(f);
  assert.equal((await f.db.pool.query('SELECT FROM link_preview_jobs WHERE checkpoint IS NOT NULL')).rowCount, 0,
    'revocation erases checkpoint metadata in the settings transaction');
  assert.equal(await f.read(f.key, f.link.id), null);
  await resumeDiscovery(t, f);
  assert.equal(await f.read(f.key, f.link.id), null);
  assert.deepEqual(f.hits, ['/guide']);
});

test('revoking a preview host while its worker is about to pause prevents a stale checkpoint write', async t => {
  let release!: () => void;
  const beforeFinish = new Promise<void>(resolve => { release = resolve; });
  let waiting = false;
  t.mock.method(Client.prototype, 'query', new Proxy(Client.prototype.query, {
    apply(run, client, args) {
      const sql = args[0];
      if (!waiting && typeof sql === 'string' && sql.startsWith('SELECT 1 FROM link_preview_owners') && sql.includes('FOR NO KEY UPDATE')) {
        waiting = true;
        return beforeFinish.then(() => Reflect.apply(run, client, args));
      }
      return Reflect.apply(run, client, args);
    },
  }));
  const f = await discoverWithBudget(t, 'Внутренняя памятка смены');
  try {
    await until(async () => waiting || undefined);
    assert.deepEqual(f.hits, ['/guide']);
    await revokeDiscovery(f);
  } finally {
    release();
  }
  const job = await until(async () => (await f.db.pool.query<{checkpoint: unknown}>(
    'SELECT checkpoint FROM link_preview_jobs WHERE ready_at>clock_timestamp()')).rows[0]);
  assert.equal(job.checkpoint, null, 'the completed settings change fences older checkpoint writes');
  await resumeDiscovery(t, f);
  assert.equal(await f.read(f.key, f.link.id), null);
  assert.deepEqual(f.hits, ['/guide']);
});

test('a host removed from the list during a redirect chain is not requested, and only its cached previews go', async t => {
  const internalHits: string[] = [];
  let release: (() => void) | undefined;
  const internal = await listen(t, '127.0.0.2', (req, res) => {
    internalHits.push(req.url!);
    html(res, page('Внутренняя вики: ' + req.url));
  });
  const site = await listen(t, '127.0.0.1', (req, res) => {
    if (req.url === '/slow') {
      const answer = () => res.writeHead(302, {location: internal + '/after-removal'}).end();
      // The first request waits for the list change; the retry under the new list answers at once.
      if (release) answer();
      else release = answer;
      return;
    }
    html(res, page('Публичный справочник'));
  });
  const f = await fixture(t, {internalHosts: [hostPort(site), hostPort(internal)]});
  const {key} = await f.issue('Смена списка между переходами');
  const cachedInternal = await f.link(key, internal + '/known');
  const cachedPublic = await f.link(key, site + '/public');
  await until(async () => (await f.read(key, cachedInternal.id)) && (await f.read(key, cachedPublic.id)) ? true : undefined);
  const slow = await f.link(key, site + '/slow');
  const answer = await until(async () => release);
  const current = await response<Settings>(await f.request(f.admin, '/admin/links/previews'), 200);
  await response(await f.request(f.admin, '/admin/links/previews', 'PUT',
    {internalHosts: [hostPort(site)], fetchesPerMinute: null, version: current.version}), 200);
  const internalAfterRemoval = await f.read(key, cachedInternal.id);
  const publicAfterRemoval = await f.read(key, cachedPublic.id);
  answer();
  await until(async () => (await f.db.pool.query('SELECT FROM link_preview_jobs')).rowCount === 0 || undefined);
  assert.deepEqual(internalHits, ['/known'], 'the redirect must not contact the removed host');
  assert.equal(await f.read(key, slow.id), null);
  assert.equal(internalAfterRemoval, null, 'the preview of the removed host is dropped at once');
  assert.equal(publicAfterRemoval?.title, 'Публичный справочник', 'public previews stay cached');
});

test('previews use ports 80 and 443 unless the administrator lists the host with its port', async t => {
  const hits: string[] = [];
  const listed = await listen(t, '127.0.0.1', (req, res) => {
    hits.push('listed ' + req.url);
    html(res, page('Вики на своём порту'));
  });
  const other = await listen(t, '127.0.0.1', (req, res) => {
    hits.push('other ' + req.url);
    html(res, page('Соседний сервис того же хоста'));
  });
  const f = await fixture(t, {internalHosts: [hostPort(listed), '127.0.0.1']});
  const {key} = await f.issue('Порты превью');
  const otherLink = await f.link(key, other + '/admin');
  const listedLink = await f.link(key, listed + '/wiki');
  assert.equal((await until(async () => (await f.read(key, listedLink.id)) ?? undefined)).title, 'Вики на своём порту');
  await delay(300);
  assert.equal(await f.read(key, otherLink.id), null);
  assert.deepEqual(hits, ['listed /wiki']);
});

test('removing a public host port revokes the cached previews admitted by that port', async t => {
  const hits: string[] = [];
  const site = await listen(t, '127.0.0.1', (req, res) => {
    hits.push(req.url!);
    html(res, page('Регламент приёмки на отдельном порту'));
  });
  const publicHost = '93.184.216.34:' + new URL(site).port;
  // Keep the address public for real outbound policy checks. Route only the
  // socket for this test address to the local HTTP fixture.
  t.mock.method(http, 'request', new Proxy(http.request, {
    apply(request, receiver, args) {
      const options = args[0];
      if (options?.hostname === '93.184.216.34') args[0] = {...options, hostname: '127.0.0.1'};
      return Reflect.apply(request, receiver, args);
    },
  }));
  const f = await fixture(t, {internalHosts: [publicHost]});
  const {key} = await f.issue('Публичная вики');
  const link = await f.link(key, 'http://' + publicHost + '/wiki');
  assert.equal((await until(async () => (await f.read(key, link.id)) ?? undefined)).title, 'Регламент приёмки на отдельном порту');
  const current = await response<Settings>(await f.request(f.admin, '/admin/links/previews'), 200);
  await response(await f.request(f.admin, '/admin/links/previews', 'PUT',
    {internalHosts: [], fetchesPerMinute: null, version: current.version}), 200);
  assert.equal(await f.read(key, link.id), null, 'revocation takes effect before the cache entry expires');
  await until(async () => (await f.db.pool.query('SELECT FROM link_preview_jobs')).rowCount === 0 || undefined);
  assert.deepEqual(hits, ['/wiki']);
});

test('a project with a long preview queue does not delay another project showing the same page', async t => {
  const hits: string[] = [];
  const site = await listen(t, '127.0.0.1', (req, res) => {
    hits.push(req.url!);
    if (req.url === '/stuck') return;
    html(res, page('Общий регламент приёмки'));
  });
  const f = await fixture(t);
  const {key} = await f.issue('Очередь первого проекта');
  await f.link(key, site + '/stuck');
  await until(async () => hits.includes('/stuck') || undefined);
  await f.link(key, site + '/shared');
  const side = await f.project('SIDE');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member'),($1,$3,'viewer')", [side.id, f.member.id, f.viewer.id]);
  const sideIssue = await response<Issue>(await f.request(f.member, '/projects/' + side.id + '/issues', 'POST', {title: 'Второй проект'}), 201);
  const sideLink = await f.link(sideIssue.key, site + '/shared');
  const preview = await until(async () => (await f.read(sideIssue.key, sideLink.id)) ?? undefined, 4000);
  assert.equal(preview.title, 'Общий регламент приёмки');
  assert.deepEqual(hits, ['/stuck', '/shared']);
});
