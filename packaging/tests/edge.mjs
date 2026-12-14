import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {lookup} from 'node:dns/promises';
import {createServer} from 'node:http';
import {request} from 'node:https';
import {setTimeout as delay} from 'node:timers/promises';

let ready = true;
let live = true;
let web = true;
const chunkDelay = Number(process.env.TASKCUP_TEST_CHUNK_DELAY || 400);
const chunks = 8;
const forwarding = ['forwarded', 'x-taskcup-network-probe', 'x-forwarded-host', 'x-forwarded-port',
  'x-taskcup-directory-principal', 'x-taskcup-directory-time', 'x-taskcup-directory-nonce', 'x-taskcup-directory-proof'];

function mock(port, service) {
  const server = createServer((req, res) => {
    if (req.url.startsWith('/fixture/foreign')) { res.end('foreign site'); return; }
    if (req.url === '/api/fixture/attachment') {
      if (req.method === 'GET') {
        res.writeHead(200, {'Content-Length': chunks});
        let sent = 0;
        const timer = setInterval(() => {
          res.write('x');
          if (++sent === chunks) { clearInterval(timer); res.end(); }
        }, chunkDelay);
        res.on('close', () => clearInterval(timer));
        return;
      }
      let bytes = 0;
      req.on('data', chunk => { bytes += chunk.length; });
      req.on('end', () => res.end(String(bytes)));
      return;
    }
    const status = new Map([
      ['/api/health/ready', ready ? 200 : 503], ['/api/health/live', live ? 200 : 503], ['/healthz', web ? 204 : 503],
    ]);
    if (req.url === '/fixture/outage') ready = false;
    if (req.url === '/fixture/dead') live = false;
    if (req.url === '/fixture/web-down') web = false;
    if (req.url === '/api/fixture/hold') {
      res.writeHead(200, {'Content-Type': 'text/event-stream'});
      res.write('data: waiting\n\n');
      return;
    }
    res.writeHead(status.get(req.url) ?? 200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({service, headers: req.headers, url: req.url}));
  });
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.write(Buffer.from([0x81, 2, 111, 107]));
    if (req.url.includes('slow')) {
      const timer = setInterval(() => socket.write(Buffer.from([0x81, 2, 111, 107])), chunkDelay);
      socket.on('close', () => clearInterval(timer));
    }
    socket.on('data', chunk => {
      if ((chunk[0] & 15) === 8) socket.end(Buffer.from([0x88, 0]));
    });
  });
  server.listen(port, '0.0.0.0');
}

async function until(work) {
  let error;
  for (let attempt = 0; attempt < 50; attempt++) {
    try { return await work(); } catch (caught) { error = caught; await delay(200); }
  }
  throw error;
}

async function get(path, status, options) {
  const result = await fetch('https://edge.taskcup.test' + path, {signal: AbortSignal.timeout(2500), ...options});
  assert.equal(result.status, status, path);
  assert.equal(result.headers.get('strict-transport-security'), 'max-age=31536000', path);
  return result;
}

async function unavailable(path) {
  const response = await get(path, 503);
  assert.equal(response.headers.get('retry-after'), '1');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {error: {code: 'SERVICE_UNAVAILABLE', message: 'Service unavailable'}});
}

function tls(maxVersion) {
  return new Promise((resolve, reject) => {
    const req = request('https://edge.taskcup.test/api/status', {minVersion: 'TLSv1', maxVersion, timeout: 2500}, result => {
      resolve(result.socket.getProtocol());
      result.resume();
    });
    req.on('error', reject).on('timeout', () => req.destroy(new Error('TLS timeout'))).end();
  });
}

async function check() {
  await until(() => get('/api/status', 200));
  const redirect = await fetch('http://edge.taskcup.test/projects?a=1', {redirect: 'manual'});
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('location'), 'https://edge.taskcup.test/projects?a=1');
  assert.equal(await tls('TLSv1.2'), 'TLSv1.2');
  await assert.rejects(tls('TLSv1.1'));
  console.log('edge: HTTP redirect, TLS 1.2 minimum and HSTS');

  const headers = Object.fromEntries(forwarding.map(header => [header, 'spoofed']));
  headers['x-forwarded-for'] = '192.0.2.44, 192.0.2.45';
  headers['x-forwarded-proto'] = 'http';
  const address = (await lookup('mock.taskcup.test')).address;
  for (const [path, service] of [['/api', 'api'], ['/REST/items', 'api'], ['/mcp', 'api'], ['/metrics', 'api'],
    ['/.well-known/oauth-authorization-server', 'api'], ['/SOCKET.IO/', 'api'], ['/restful', 'web'], ['/projects', 'web']]) {
    const result = await get(path, 200, {headers});
    if (path === '/SOCKET.IO/') {
      assert.match(result.headers.get('set-cookie') ?? '', /^taskcup_affinity=single; Path=\/; Secure; HttpOnly; SameSite=Lax$/);
      assert.equal(result.headers.get('cache-control'), 'private');
    } else {
      assert.equal(result.headers.get('set-cookie'), null);
    }
    const response = await result.json();
    assert.equal(response.service, service, path);
    assert.equal(response.url, path);
    assert.equal(response.headers['x-forwarded-for'], address);
    assert.equal(response.headers['x-forwarded-proto'], 'https');
    for (const header of forwarding) assert.equal(response.headers[header], undefined, header);
  }
  console.log('edge: API and web routes, forged forwarding and directory headers stripped, socket peer preserved');

  const affinity = await get('/socket.io/', 200, {headers: {
    cookie: 'first=one; taskcup_affinity=single; second=two',
  }});
  assert.equal(affinity.headers.get('set-cookie'), null);
  assert.equal((await affinity.json()).headers.cookie, 'first=one; second=two',
    'the affinity cookie must stay at the edge');
  console.log('edge: an existing affinity cookie is kept out of the API request');

  for (const path of ['/api/policies/admission', '/API/POLICIES/ADMISSION/', '/api/policies/%61dmission'])
    await get(path, 403, {headers});
  for (const [method, path, status] of [['GET', '/API/POLICIES/ADMISSION/', 200], ['HEAD', '/api/status', 200],
    ['POST', '/api/policies/admission', 403], ['GET', '/api/projects', 403]]) {
    const result = await fetch('http://edge.taskcup.test:8081' + path, {method, headers: {
      'x-forwarded-for': '192.0.2.44', 'x-taskcup-network-probe': '1',
    }});
    assert.equal(result.status, status, method + ' ' + path);
    if (method === 'GET' && status === 200) {
      const probe = (await result.json()).headers;
      assert.equal(probe['x-forwarded-for'], '192.0.2.44');
      assert.equal(probe['x-taskcup-network-probe'], '1');
    }
  }
  console.log('edge: admission blocked on public HTTPS, private listener accepts only probe routes and methods');

  const pending = new AbortController();
  await get('/api/fixture/hold', 200, {signal: pending.signal});
  await unavailable('/api/projects');
  const socket = new WebSocket('wss://edge.taskcup.test/socket.io/?transport=websocket');
  try {
    const closed = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket exceeded its tunnel timeout')), 3500);
      socket.addEventListener('close', () => { clearTimeout(timer); resolve(); }, {once: true});
    });
    assert.equal(await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket timeout')), 2500);
      socket.addEventListener('message', event => { clearTimeout(timer); resolve(event.data); }, {once: true});
      socket.addEventListener('error', event => { clearTimeout(timer); reject(event.error ?? new Error('WebSocket error')); },
        {once: true});
    }), 'ok');
    await closed;
  } finally {
    socket.close();
    pending.abort();
  }
  console.log('edge: independent API and realtime limits, WebSocket upgrade, message and tunnel timeout');

  await get('/fixture/outage', 200);
  await until(() => unavailable('/api/projects'));
  await unavailable('/socket.io');
  await get('/api/status', 200);
  await get('/api/health/live', 200);
  await get('/fixture/web-down', 200);
  await until(() => unavailable('/projects'));
  await fetch('http://mock.taskcup.test:8080/fixture/dead');
  await until(() => unavailable('/api/status'));
  console.log('edge: 503 body and retry headers, readiness, independent liveness and web health');
}

async function checkSlowTransfer() {
  const url = 'https://edge.taskcup.test/api/fixture/attachment';
  const signal = AbortSignal.timeout(chunks * chunkDelay + 4000);
  const body = (async function* () {
    for (let sent = 0; sent < chunks; sent++) {
      await delay(chunkDelay);
      yield Buffer.from('x');
    }
  })();
  await until(() => get('/api/status', 200));
  const websocket = async () => {
    const socket = new WebSocket('wss://edge.taskcup.test/socket.io/?transport=websocket&slow');
    let received = 0;
    try {
      await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {once: true});
        socket.addEventListener('close', () => reject(new Error('WebSocket closed during transfer')), {once: true});
        socket.addEventListener('message', event => {
          if (event.data !== 'ok') reject(new Error('Unexpected WebSocket message'));
          if (++received > chunks) resolve();
        });
      });
    } finally { socket.close(); }
    console.log('edge: realtime frames continued during the slow transfers');
  };
  const results = await Promise.allSettled([
    fetch(url, {method: 'POST', body, duplex: 'half', signal}).then(async res => {
      assert.equal(await res.text(), String(chunks));
      console.log('edge: slow upload completed');
    }),
    fetch(url, {signal}).then(async res => {
      assert.equal(await res.text(), 'x'.repeat(chunks));
      console.log('edge: slow download completed');
    }),
    websocket(),
  ]);
  const failures = results.flatMap((result, index) => result.status === 'rejected' ?
    [`${['upload', 'download', 'WebSocket'][index]}: ${result.reason}`] : []);
  assert.deepEqual(failures, []);
}

async function checkStalledUpload() {
  await until(() => get('/api/status', 200));
  await new Promise((resolve, reject) => {
    const req = request('https://edge.taskcup.test/api/fixture/attachment', {
      method: 'POST', headers: {'Content-Length': 102400}, timeout: 3500,
    }, res => {
      res.resume();
      if (res.statusCode === 499 || res.statusCode >= 500) resolve();
      else reject(new Error(`Unexpected stalled upload response ${res.statusCode}`));
      req.destroy();
    });
    req.on('error', error => error.code === 'ECONNRESET' ? resolve() : reject(error));
    req.on('timeout', () => req.destroy(new Error('Caddy left a stalled upload connected')));
    req.write(Buffer.alloc(10240));
  });
  assert.equal(await (await get('/api/fixture/attachment', 200, {method: 'POST', body: 'ok'})).text(), '2');
  console.log('edge: HTTP/1.1 stalled upload dropped and API still responds');
}

const proxies = ['nginx', 'caddy', 'traefik'];
const canonical = 'edge.taskcup.test';
const visitorIP = '10.232.49.20';
const proxyHeaders = {'x-forwarded-for': '192.0.2.44, 192.0.2.45',
  'x-forwarded-proto': 'http', 'x-forwarded-host': 'forged.taskcup.test', forwarded: 'for=192.0.2.46'};

async function checkForeign() {
  for (const proxy of proxies) {
    await until(async () => {
      const response = await fetch(`https://${proxy}-foreign.taskcup.test`, {
        signal: AbortSignal.timeout(2000),
      });
      assert.equal(response.status, 200, proxy);
      assert.equal(await response.text(), 'foreign site', proxy);
    });
  }
  console.log('proxy edge: unrelated site is still served by nginx, Caddy and Traefik');
}

async function checkProxy() {
  for (const proxy of proxies) {
    const url = `https://${proxy}.taskcup.test`;
    const get = (path, options) => fetch(url + path, {
      headers: proxyHeaders, signal: AbortSignal.timeout(5000), ...options,
    });
    await until(async () => {
      const response = await get('/api/status');
      assert.equal(response.status, 200, `${proxy} does not reach the Taskcup HTTP listener`);
      const {headers} = await response.json();
      assert.equal(headers['x-forwarded-for'], visitorIP, proxy);
      assert.equal(headers['x-forwarded-proto'], 'https', proxy);
      assert.equal(headers['x-forwarded-host'], undefined, proxy);
      assert.equal(headers.forwarded, undefined, proxy);
      assert.equal(headers.host, canonical, proxy);
    });
    const body = Buffer.alloc(25 * 1024 * 1024);
    assert.equal(await (await get('/api/fixture/attachment', {method: 'POST', body})).text(), String(body.length), proxy);
    assert.equal((await get('/api/policies/admission')).status, 403, proxy);
    const socket = new WebSocket(url.replace('https:', 'wss:') + '/socket.io/?transport=websocket', {headers: proxyHeaders});
    try {
      assert.equal(await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${proxy} WebSocket timeout`)), 4000);
        socket.addEventListener('message', event => { clearTimeout(timer); resolve(event.data); }, {once: true});
        socket.addEventListener('error', event => { clearTimeout(timer); reject(event.error ?? new Error(`${proxy} WebSocket failed`)); }, {once: true});
      }), 'ok');
    } finally { socket.close(); }
    console.log(`proxy edge: ${proxy} preserves the visitor IP, large requests and WebSockets, and blocks admission`);
  }

  const direct = await fetch(`http://${canonical}:8080/api/status`, {headers: proxyHeaders});
  assert.equal(direct.status, 200);
  const {headers} = await direct.json();
  assert.equal(headers['x-forwarded-for'], visitorIP);
  assert.equal(headers['x-forwarded-host'], undefined);
  assert.equal(headers['x-forwarded-proto'], 'https');
  await assert.rejects(fetch('http://taskcup-edge:8081/api/status', {signal: AbortSignal.timeout(1500)}));
  console.log('proxy edge: a container outside the trusted proxy addresses cannot spoof the client or reach admission');
  await checkForeign();

  await fetch('http://mock.taskcup.test:8080/fixture/outage');
  for (const proxy of proxies) {
    await until(async () => {
      const response = await fetch(`https://${proxy}.taskcup.test/api/projects`, {headers: proxyHeaders});
      assert.equal(response.status, 503, proxy);
      assert.equal(response.headers.get('retry-after'), '1', proxy);
      assert.equal(response.headers.get('cache-control'), 'no-store', proxy);
      assert.deepEqual(await response.json(), {error: {code: 'SERVICE_UNAVAILABLE', message: 'Service unavailable'}});
    });
  }
  console.log('proxy edge: nginx, Caddy and Traefik pass Taskcup 503 responses through');
}

if (process.argv[2] === 'mock') {
  mock(3000, 'api');
  mock(8080, 'web');
} else {
  process.env.NODE_EXTRA_CA_CERTS = '/fixture/cert.pem';
  const {setDefaultCACertificates, getCACertificates} = await import('node:tls');
  const {readFileSync} = await import('node:fs');
  setDefaultCACertificates([...getCACertificates('default'), readFileSync(process.env.NODE_EXTRA_CA_CERTS, 'utf8')]);
  if (process.argv[2] === 'foreign') await checkForeign();
  else if (process.argv[2] === 'proxy') await checkProxy();
  else if (process.argv[2] === 'slow') await checkSlowTransfer();
  else if (process.argv[2] === 'stall') await checkStalledUpload();
  else await check();
}
