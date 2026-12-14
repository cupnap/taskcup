import assert from 'node:assert/strict';
import {createServer, type RequestListener} from 'node:http';
import type {AddressInfo} from 'node:net';
import {test, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {previewTarget} from '../src/modules/links/preview-target';
import {issueFixture, response} from './issues-fixture';

type Preview = {title: string | null; description: string | null; siteName: string | null};
type Link = {id: string; version: number; preview: Preview | null};
const input = (url: string) => ({title: 'Спецификация склада', url, kind: 'page', display: 'card'});

async function fixture(t: TestContext, handler: RequestListener) {
  const integration = await issueFixture(t);
  // The stub plays a public site: previews reach a loopback address only through the administrator's preview list.
  await integration.db.pool.query("UPDATE policy_settings SET outgoing_domains=ARRAY['127.0.0.1']");
  const mock = createServer(handler);
  await new Promise<void>(resolve => mock.listen(0, '127.0.0.1', resolve));
  await integration.db.pool.query('UPDATE link_preview_settings SET internal_hosts=ARRAY[$1]',
    ['127.0.0.1:' + (mock.address() as AddressInfo).port]);
  t.after(() => new Promise<void>(resolve => {
    mock.close(() => resolve());
    mock.closeAllConnections();
  }));
  return {...integration, origin: `http://127.0.0.1:${(mock.address() as AddressInfo).port}`,
    path: '/projects/' + integration.main.id + '/pages'};
}

async function until<T>(check: () => Promise<T | undefined>) {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw Error('Preview condition was not reached');
    await delay(45);
  }
}

function html(body: string) {
  return '<!doctype html><html><head>' + body + '</head><body><p>Содержимое</p></body></html>';
}

test('smart link caches whitelisted Open Graph and oEmbed metadata (https://ogp.me/, https://oembed.com/#section2.3)', async t => {
  let calls = 0;
  const f = await fixture(t, (req, res) => {
    calls++;
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.url?.includes('чувствительные'), false);
    if (req.url === '/warehouse.json') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({version: '1.0', type: 'rich', title: 'Склад «Север»', provider_name: 'Вики',
        description: null, width: 800, height: 450, html: '<iframe src="https://example.test/private"></iframe>',
        author_name: 'Автор авторов', thumbnail_url: 'http://127.0.0.1/private', cache_age: 3600}));
      return;
    }
    assert.equal(req.url, '/warehouse');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(html('<title>Запасной заголовок</title><meta property="og:title" content="Заголовок OG">' +
      '<meta property="og:description" content="Инструкции &amp; порядок приёмки">' +
      '<meta property="og:site_name" content="Открытая вики">' +
      '<link rel="alternate" type="application/json+oembed" href="/warehouse.json">'));
  });
  const saved = await response<Link>(await f.request(f.admin, f.path, 'POST', input(f.origin + '/warehouse?token=чувствительные#внутренний')), 201);
  const detail = f.path + '/' + saved.id;
  const preview = await until(async () => (await response<Link>(await f.request(f.viewer, detail), 200)).preview ?? undefined);
  assert.deepEqual(preview, {title: 'Склад «Север»', description: 'Инструкции & порядок приёмки', siteName: 'Вики'});
  assert.equal(calls, 2);
  const data = await response<{items: Link[]}>(await f.request(f.viewer, f.path), 200);
  assert.deepEqual(data.items[0]?.preview, preview);
  assert.equal(calls, 2);
  assert.doesNotMatch(JSON.stringify(data.items[0]?.preview), /iframe|Автор|thumbnail|127\.0\.0\.1/);
});

test('previews cached before route tracking are ignored and refreshed', async t => {
  const f = await fixture(t, (_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(html('<title>Сверенная накладная</title>'));
  });
  const url = f.origin + '/legacy-cache';
  const created = await response<Link>(await f.request(f.admin, f.path, 'POST', {...input(url), display: 'url'}), 201);
  const cached = previewTarget(url, 'card');
  assert.ok(cached);
  await f.db.pool.query(`
    INSERT INTO link_previews(key,preview,expires_at)
    VALUES($1,'{"title":"Устаревшая накладная","description":null,"siteName":null}',now()+interval '10 minutes')`, [cached.key]);
  const detail = f.path + '/' + created.id;
  const updated = await response<Link>(await f.request(f.admin, detail, 'PUT', {...input(url), version: created.version}), 200);
  assert.equal(updated.preview, null);
  const refreshed = await until(async () => (await response<Link>(await f.request(f.viewer, detail), 200)).preview ?? undefined);
  assert.equal(refreshed.title, 'Сверенная накладная');
});

test('private metadata is discarded and a fetch of the previous address never shows on a changed link', async t => {
  const requests: string[] = [];
  let finishOld: (() => void) | undefined;
  const f = await fixture(t, (req, res) => {
    requests.push(req.url!);
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/old') {
      finishOld = () => res.end(html('<meta property="og:title" content="Старая версия">'));
      return;
    }
    if (req.url === '/private') res.setHeader('Cache-Control', 'private, no-store');
    res.end(html('<meta property="og:title" content="Запрещённый или устаревший текст">'));
  });
  const created = await response<Link>(await f.request(f.admin, f.path, 'POST', input(f.origin + '/old')), 201);
  const detail = f.path + '/' + created.id;
  const releaseOld = await until(async () => finishOld);
  const secondProject = await f.project('SIDE');
  const secondPath = '/projects/' + secondProject.id + '/pages';
  await response(await f.request(f.admin, secondPath, 'POST', input(f.origin + '/independent')), 201);
  await until(async () => requests.includes('/independent') || undefined);
  const edited = await response<Link>(await f.request(f.admin, detail, 'PUT', {...input(f.origin + '/private'), version: created.version}), 200);
  assert.equal(requests.includes('/private'), false);
  releaseOld();
  await until(async () => requests.includes('/private') || undefined);
  await until(async () => {
    const result = await f.db.pool.query('SELECT 1 FROM link_preview_jobs WHERE owner_id=$1', [f.main.id]);
    return result.rowCount === 0 || undefined;
  });
  assert.equal((await response<Link>(await f.request(f.viewer, detail), 200)).preview, null);
  assert.equal(edited.version, created.version + 1);
  await response(await f.request(f.admin, detail + '?version=' + edited.version, 'DELETE'), 204);
  await response(await f.request(f.viewer, detail), 404);
});

test('a failed provider retries and a recovered lease fences out the first worker result', async t => {
  let calls = 0;
  let finishFirst: (() => void) | undefined;
  const f = await fixture(t, (_req, res) => {
    calls++;
    if (calls === 1) {
      res.writeHead(503).end();
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    if (calls === 2) {
      finishFirst = () => res.end(html('<meta property="og:title" content="Прежний захват">'));
      return;
    }
    res.end(html('<meta property="og:title" content="Восстановленный захват">'));
  });
  const {id} = await response<Link>(await f.request(f.admin, f.path, 'POST', input(f.origin + '/manual')), 201);
  const releaseFirst = await until(async () => finishFirst);
  const detail = f.path + '/' + id;
  await f.db.pool.query("UPDATE link_preview_owners SET lease_until='-infinity' WHERE owner_id=$1", [f.main.id]);
  const preview = await until(async () => (await response<Link>(await f.request(f.admin, detail), 200)).preview ?? undefined);
  releaseFirst();
  assert.equal(preview.title, 'Восстановленный захват');
  assert.equal(calls, 3);
  assert.equal((await response<Link>(await f.request(f.admin, detail), 200)).preview?.title, 'Восстановленный захват');
});
