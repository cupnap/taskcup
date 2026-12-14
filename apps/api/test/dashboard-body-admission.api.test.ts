import assert from 'node:assert/strict';
import {request, type ClientRequest} from 'node:http';
import test from 'node:test';
import {gzipSync} from 'node:zlib';
import {requestLimits, type Dashboard} from '@taskcup/shared';
import {AccessService, tokenHash} from '../src/core';
import {authenticatedDocumentBodyKey} from '../src/core/api-schema';
import {nativeRestPrefix} from '../src/core/rest-api';
import {routeDefinitions} from '../src/core/route-patterns';
import {issueFixture, rejected, response} from './issues-fixture';

const csrf = {origin: 'http://taskcup.test', 'x-taskcup-request': '1'};

function beginRequest(url: string, method: string, headers: Record<string, string>) {
  let req!: ClientRequest;
  const result = new Promise<{status: number | undefined; body: {error: {code: string}}}>((resolve, reject) => {
    req = request(url, {method, headers, agent: false, signal: AbortSignal.timeout(5000)}, res => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', chunk => body += chunk);
      res.once('error', reject);
      res.once('end', () => {
        req.destroy();
        try { resolve({status: res.statusCode, body: JSON.parse(body)}); }
        catch (error) { reject(error); }
      });
    });
    req.once('error', reject);
  });
  req.flushHeaders();
  return {req, result};
}

test('dashboard JSON writes reject missing credentials, CSRF and permission before reading the body', async t => {
  const f = await issueFixture(t);
  const saved = await response<Dashboard>(await f.request(f.admin, '/dashboards', 'POST', {name: 'Операции склада'}), 201);
  const restRoot = f.base.replace(/\/api$/, '');
  const routes = [
    ['POST', f.base, '/dashboards'], ['PATCH', f.base, '/dashboards/' + saved.id],
    ['PATCH', f.base, '/dashboards/system'], ['POST', restRoot, nativeRestPrefix + '/dashboards'],
  ] as const;
  for (const [method, base, path] of routes) {
    for (const encoding of ['identity', 'gzip']) {
      const bodyHeaders = {'content-type': 'application/json', 'content-length': String(requestLimits.jsonBytes + 1),
        'content-encoding': encoding};
      const cases: [string, Record<string, string>, number, string][] = [
        ['missing session', csrf, 401, 'UNAUTHENTICATED'],
        ['invalid session', {...csrf, cookie: 'taskcup_session=invalid'}, 401, 'UNAUTHENTICATED'],
        ['invalid bearer', {authorization: 'Bearer invalid'}, 401, 'UNAUTHENTICATED'],
        ['missing CSRF header', {cookie: f.admin.cookie, origin: csrf.origin}, 403, 'CSRF_REJECTED'],
      ];
      if (path === '/dashboards/system') cases.push(['missing permission', {...csrf, cookie: f.member.cookie}, 403, 'FORBIDDEN']);
      for (const [scenario, headers, status, code] of cases) {
        const label = `${method} ${path.replace(saved.id, ':dashboardId')} (${encoding}, ${scenario})`;
        // The body stays unsent. Any attempt to read it blocks the rejection.
        const {result} = beginRequest(base + path, method, {...bodyHeaders, ...headers});
        const [rejection, health] = await Promise.all([result, fetch(f.base + '/health', {signal: AbortSignal.timeout(5000)})]);
        assert.deepEqual(await response(health, 200), {status: 'ok'});
        assert.equal(rejection.status, status, label);
        assert.equal(rejection.body.error.code, code, label);
        t.diagnostic(`${label}: HTTP ${status} before any body bytes`);
      }
    }
  }
});

test('signed-in dashboard JSON writes accept gzip and validate malformed input', async t => {
  const f = await issueFixture(t);
  const headers = {...csrf, cookie: f.admin.cookie, 'content-type': 'application/json'};
  const create = (body: string | Uint8Array<ArrayBuffer>, encoding = 'identity') => fetch(f.base + '/dashboards', {
    method: 'POST', headers: {...headers, 'content-encoding': encoding}, body,
  });
  const name = 'Сверка поставок';
  const saved = await response<Dashboard>(await create(new Uint8Array(gzipSync(JSON.stringify({name}))), 'gzip'), 201);
  assert.equal(saved.name, name);
  await rejected(await create('{"name":'), 400, 'INVALID_INPUT');
  await rejected(await create('[]'), 400, 'INVALID_INPUT');
});

test('the dashboard JSON limit applies to decoded bytes', async t => {
  const f = await issueFixture(t);
  const route = [...routeDefinitions(f.app)].find(({parts, handler}) =>
    parts.join('/') === 'dashboards' && Reflect.hasMetadata(authenticatedDocumentBodyKey, handler));
  assert.ok(route);
  // Exercise the real parser with a tiny limit so the test needs only ordinary short strings.
  const original = Reflect.getMetadata(authenticatedDocumentBodyKey, route.handler);
  const limit = 128;
  Reflect.defineMetadata(authenticatedDocumentBodyKey, limit, route.handler);
  t.after(() => Reflect.defineMetadata(authenticatedDocumentBodyKey, original, route.handler));
  const body = JSON.stringify({name: 'Инвентаризация '.repeat(5)});
  const compressed = new Uint8Array(gzipSync(body));
  assert.ok(compressed.byteLength < limit && Buffer.byteLength(body) > limit);
  await rejected(await fetch(f.base + '/dashboards', {method: 'POST', body: compressed,
    headers: {...csrf, cookie: f.admin.cookie, 'content-type': 'application/json', 'content-encoding': 'gzip'},
  }), 413, 'PAYLOAD_TOO_LARGE');
});

test('revoking a dashboard session during upload prevents the write', async t => {
  const f = await issueFixture(t);
  const access = f.app.get(AccessService);
  const authenticate = access.authenticate.bind(access);
  let notifyAdmission!: () => void;
  const admitted = new Promise<void>(resolve => {notifyAdmission = resolve;});
  t.mock.method(access, 'authenticate', async (...args: Parameters<typeof authenticate>) => {
    const actor = await authenticate(...args);
    if (actor?.id === f.admin.id) notifyAdmission();
    return actor;
  });
  const name = 'Раскладка незавершённой загрузки';
  const body = JSON.stringify({name});
  const {req, result} = beginRequest(f.base + '/dashboards', 'POST', {
    ...csrf, cookie: f.admin.cookie, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)),
  });
  await Promise.race([admitted, result.then(rejection => assert.fail(`Rejected before first credential check: ${rejection.status}`))]);
  await f.db.pool.query('DELETE FROM sessions WHERE token_hash=$1', [tokenHash(f.admin.cookie.split('=')[1]!)]);
  req.end(body);
  const rejection = await result;
  assert.equal(rejection.status, 401);
  assert.equal(rejection.body.error.code, 'UNAUTHENTICATED');
  const {rowCount} = await f.db.pool.query('SELECT 1 FROM dashboards WHERE name=$1', [name]);
  assert.equal(rowCount, 0);
});
