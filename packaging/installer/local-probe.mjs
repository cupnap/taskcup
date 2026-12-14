import assert from 'node:assert/strict';
import {get} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';

const [action, port] = process.argv.slice(1);
const origin = new URL('http://localhost:' + port).origin;
const email = 'admin@example.test';
const password = 'Taskcup release fixture password 27!';
const state = {issue: 'LOC-1', title: 'Local release fixture'};
const attachmentPath = '/api/issues/' + state.issue + '/attachments';
const attachmentText = 'Stored locally across restarts and upgrades.\n';
let cookie = '';

async function request(path, status, {method = 'GET', body, headers = {}} = {}) {
  const json = body !== undefined && !(body instanceof FormData);
  const response = await fetch(origin + path, {
    method,
    headers: {
      origin, 'x-taskcup-request': '1', ...(cookie && {cookie}),
      ...(json && {'content-type': 'application/json'}), ...headers,
    },
    body: json ? JSON.stringify(body) : body,
    redirect: 'manual',
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(response.status, status, method + ' ' + path);
  return response;
}

async function ready() {
  for (let attempt = 0; ; attempt++) {
    try { await request('/api/health/ready', 200); break; }
    catch (error) {
      if (attempt === 89) throw error;
      await delay(500);
    }
  }
}

async function login() {
  const response = await request('/api/auth/login', 200, {method: 'POST', body: {email, password}});
  const cookies = response.headers.getSetCookie();
  assert.ok(cookies.some(value => /; HttpOnly(?:;|$)/i.test(value)));
  assert.ok(!cookies.some(value => /; Secure(?:;|$)/i.test(value)));
  cookie = cookies.map(value => value.split(';', 1)[0]).join('; ');
}

async function verifyAttachment() {
  const {items} = await (await request(attachmentPath, 200)).json();
  assert.equal(items.length, 1);
  assert.equal(await (await request(attachmentPath + '/' + items[0].id, 200)).text(), attachmentText);
}

async function verifyArchive() {
  await request('/api/auth/admin/verify', 204, {method: 'POST', body: {password}});
  const backups = '/api/admin/site-export/backups';
  const {id} = await (await request(backups, 202, {method: 'POST', body: {format: 'native'}})).json();
  const archive = backups + '/' + id;
  for (let attempt = 0; ; attempt++) {
    const backup = await (await request(archive, 200)).json();
    assert.notEqual(backup.state, 'failed', JSON.stringify(backup));
    if (backup.state === 'ready') {
      assert.ok(backup.encrypted && backup.verifiedAt);
      const bytes = Buffer.from(await (await request(archive + '/archive', 200)).arrayBuffer());
      assert.equal(bytes.length, backup.sizeBytes);
      assert.ok(bytes.subarray(0, 16).equals(Buffer.from('TASKCUP-BACKUP\0\x02')));
      console.log('local-runtime: the worker created and verified a downloadable encrypted site archive');
      return;
    }
    assert.ok(attempt < 119, 'site backup did not finish');
    await delay(500);
  }
}

async function create() {
  let link = '';
  for await (const chunk of process.stdin) link += chunk;
  const setupLink = new URL(link.trim());
  assert.equal(setupLink.origin, origin);
  assert.equal(setupLink.pathname, '/setup');
  const setupCode = /^#code=([0-9a-f]{64})$/.exec(setupLink.hash)?.[1];
  assert.ok(setupCode, 'expected one valid administrator link');
  const page = await request('/setup', 200, {headers: {accept: 'text/html'}});
  assert.equal(page.headers.get('strict-transport-security'), null);
  assert.ok(page.headers.get('content-security-policy').includes('ws://localhost:' + port));
  const entry = /src="(\/assets\/index-[^"]+\.js)"/.exec(await page.text())?.[1];
  assert.ok(entry, 'no compiled web entry');
  await request(entry, 200, {method: 'HEAD'});
  const alternateHost = await fetch('http://127.0.0.1:' + port + '/setup', {redirect: 'manual'});
  assert.equal(alternateHost.status, 308);
  assert.equal(new URL(alternateHost.headers.get('location')).href, origin + '/setup');
  const unknownHostStatus = await new Promise((resolve, reject) => {
    get(origin + '/api/auth/setup', {
      headers: {host: 'untrusted.example.test'}, signal: AbortSignal.timeout(3000),
    }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(unknownHostStatus, 421, 'unknown Host reached Taskcup');
  await request('/api/policies/admission', 403, {headers: {'x-taskcup-network-probe': '1'}});
  await request('/api/auth/setup', 201, {method: 'POST', body: {email, password, name: 'Local release admin', setupCode}});
  await request('/api/auth/setup', 409, {method: 'POST', body: {email, password, name: 'Local release admin', setupCode}});
  await login();
  const project = await (await request('/api/projects', 201, {
    method: 'POST', body: {key: 'LOC', name: 'Local fixture'},
  })).json();
  const issue = await (await request('/api/projects/' + project.id + '/issues', 201, {
    method: 'POST', body: {title: state.title},
  })).json();
  assert.equal(issue.key, state.issue);
  const form = new FormData();
  form.set('file', new Blob([attachmentText], {type: 'text/plain'}), 'local.txt');
  await request(attachmentPath, 201, {method: 'POST', body: form});
  await verifyAttachment();
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/socket.io/?EIO=4&transport=websocket', {
    headers: {origin, cookie},
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket handshake timed out')), 5000);
      socket.addEventListener('message', ({data}) => {
        clearTimeout(timer);
        assert.ok(data.startsWith('0'), 'expected Engine.IO handshake');
        resolve();
      }, {once: true});
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('WebSocket connection failed'));
      }, {once: true});
    });
  } finally { socket.close(); }
  console.log('local-runtime: administrator link, one-time setup, localhost HTTP login, attachment and WebSocket');
  await verifyArchive();
}

await ready();
if (action === 'create') {
  await create();
} else if (action === 'verify') {
  await login();
  await request('/projects', 200, {headers: {accept: 'text/html'}});
  const issue = await (await request('/api/issues/' + state.issue, 200)).json();
  assert.equal(issue.title, state.title);
  await verifyAttachment();
} else if (action === 'fresh') {
  const setup = await (await request('/api/auth/setup', 200)).json();
  assert.equal(setup.webSetupEnabled, true);
} else {
  throw new Error('Unknown local test action');
}
