import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {deflateSync} from 'node:zlib';

const domain = process.env.TASKCUP_TEST_DOMAIN || 'taskcup.example.test';
const origin = 'https://' + domain;
const proxyPort = process.env.TASKCUP_TEST_PROXY_PORT;
const endpoint = proxyPort ? `${origin}:${proxyPort}` : origin;
const name = 'Release administrator';
const email = 'admin@example.test';
const password = 'Taskcup release fixture password 27!';
const title = 'Updated through the public HTTPS endpoint';
const content = 'Taskcup release attachment: проверка вложения\n';
const forgedIP = '192.0.2.44';
let cookie = '';
const statePath = '/state/site.json';

async function request(path, status, {method = 'GET', body, headers = {}} = {}) {
  const json = body !== undefined && !(body instanceof FormData);
  const response = await fetch(endpoint + path, {
    method,
    headers: {
      origin, 'x-taskcup-request': '1', ...(cookie && {cookie}),
      ...(json && {'content-type': 'application/json'}), ...headers,
    },
    body: json ? JSON.stringify(body) : body,
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(response.status, status, method + ' ' + path);
  return response;
}

async function until(work, attempts = 90) {
  let failure;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { return await work(); } catch (error) { failure = error; }
    await delay(500);
  }
  throw failure;
}

async function ready() {
  await until(() => request('/api/health/ready', 200));
  const redirect = await fetch('http://' + domain + '/projects?tab=work', {
    redirect: 'manual', signal: AbortSignal.timeout(7000),
  });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('location'), origin + '/projects?tab=work');
  const document = await until(() => request('/projects', 200, {headers: {accept: 'text/html'}}), 20);
  assert.equal(document.headers.get('strict-transport-security'), 'max-age=31536000');
  const entry = /src="(\/assets\/index-[^"]+\.js)"/.exec(await document.text())?.[1];
  assert.ok(entry, 'no compiled web entry');
  await request(entry, 200, {method: 'HEAD'});
}

async function login() {
  const response = await request('/api/auth/login', 200, {method: 'POST', body: {email, password}});
  const cookies = response.headers.getSetCookie();
  assert.ok(cookies.some(value => /; secure(?:;|$)/i.test(value)), 'session cookie has no Secure attribute');
  cookie = cookies.map(value => value.split(';', 1)[0]).join('; ');
}

async function updateFromSocket(project, issue) {
  const socketUrl = endpoint.replace('https:', 'wss:') + '/socket.io/?EIO=4&transport=websocket';
  const socket = new WebSocket(socketUrl, {headers: {origin, cookie}});
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No matching issue update over WebSocket')), 15000);
      function end(error) {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      }
      socket.addEventListener('error', () => end(new Error('WebSocket connection failed')));
      socket.addEventListener('close', () => end(new Error('WebSocket disconnected before the issue updated')));
      socket.addEventListener('message', ({data}) => {
        if (data.startsWith('0')) socket.send('40');
        else if (data === '2') socket.send('3');
        else if (data.startsWith('40')) socket.send('421' + JSON.stringify(['project.subscribe', {projectId: project.id}]));
        else if (data.startsWith('431')) {
          try {
            assert.deepEqual(JSON.parse(data.slice(3)), [{ok: true}]);
            void request('/api/issues/' + issue.key, 200, {method: 'PATCH', body: {title}}).catch(end);
          } catch (error) { end(error); }
        } else if (data.startsWith('42')) {
          const [event, value] = JSON.parse(data.slice(2));
          if (event === 'project.event' && value.type === 'issue.updated' && value.payload.issueId === issue.id) end();
        }
      });
    });
  } finally { socket.close(); }
}

function issuePath(state) { return '/api/issues/' + state.issue; }
function attachmentPath(state) { return issuePath(state) + '/attachments/' + state.attachment; }

async function create() {
  await ready();
  let output = '';
  for await (const chunk of process.stdin) output += chunk;
  const links = [...output.matchAll(/https:\/\/([^/\s]+)\/setup#code=([A-Za-z0-9_-]+)/g)];
  assert.equal(links.length, 1, 'installer must give exactly one setup link');
  assert.equal(links[0][1], domain);
  await request('/setup', 200, {headers: {accept: 'text/html'}});
  const setup = await (await request('/api/auth/setup', 200)).json();
  assert.equal(setup.required, true);
  assert.equal(setup.webSetupEnabled, true);
  await request('/api/auth/setup', 201, {method: 'POST', body: {email, password, name, setupCode: links[0][2]}});
  await login();
  const project = await (await request('/api/projects', 201, {
    method: 'POST', body: {key: 'REL', name: 'Release fixture'},
  })).json();
  const issue = await (await request('/api/projects/' + project.id + '/issues', 201, {
    method: 'POST', body: {title: 'Created on a clean server'},
  })).json();
  const form = new FormData();
  form.set('file', new Blob([content], {type: 'text/plain'}), 'release-check.txt');
  const attachments = '/api/issues/' + issue.key + '/attachments';
  const upload = await (await request(attachments, 201, {method: 'POST', body: form})).json();
  const state = {project: project.id, issue: issue.key, attachment: upload.id};
  assert.equal(await (await request(attachmentPath(state), 200)).text(), content);
  await updateFromSocket(project, issue);
  await writeFile(statePath, JSON.stringify(state), {mode: 0o600});
  console.log('system: personal setup link, secure login, project, issue, attachment and subscribed WebSocket update');
}

async function verify() {
  await ready();
  await login();
  const state = JSON.parse(await readFile(statePath));
  const issue = await (await request(issuePath(state), 200)).json();
  assert.equal(issue.title, title);
  assert.equal(await (await request(attachmentPath(state), 200)).text(), content);
  console.log('system: original issue and attachment readable');
}

async function corrupt() {
  await login();
  const state = JSON.parse(await readFile(statePath));
  await request(issuePath(state), 200, {method: 'PATCH', body: {title: 'Edited after taking snapshot'}});
}

async function denied() {
  const headers = {
    accept: 'text/html', 'accept-language': 'ru', 'x-forwarded-for': forgedIP, 'x-taskcup-network-probe': '1',
  };
  const page = await until(() => request('/projects', 403, {headers}), 12);
  assert.match(await page.text(), /Доступ из этой сети закрыт/);
  await request('/api/projects', 403, {headers});
  await request('/api/policies/admission', 403, {headers});
  await request('/api/health/live', 200);
  const port = await fetch('http://' + domain + ':8081/api/status', {signal: AbortSignal.timeout(3000)})
    .then(() => true, () => false);
  assert.equal(port, false, 'private admission listener externally reachable');
  console.log('system: forged X-Forwarded-For denied by real network policy and admission is private');
}

async function allowed() {
  const headers = {'x-forwarded-for': `${forgedIP}, 192.0.2.45`, 'x-forwarded-host': 'forged.example.test',
    'x-forwarded-proto': 'http'};
  await until(() => request('/api/status', 200, {headers}), 12);
  await request('/projects', 200, {headers: {...headers, accept: 'text/html'}});
}

async function maxUpload() {
  await login();
  const state = JSON.parse(await readFile(statePath));
  const {maxBytes} = await (await request('/api/attachments/settings', 200)).json();
  assert.ok(maxBytes >= 25 * 1024 * 1024, 'expected at least the default deployment upload size');
  const form = new FormData();
  form.set('file', new Blob([Buffer.alloc(maxBytes, 65)], {type: 'text/plain'}), 'maximum-size.txt');
  const upload = await (await request(issuePath(state) + '/attachments', 201, {method: 'POST', body: form})).json();
  const download = await request(attachmentPath({...state, attachment: upload.id}), 200);
  assert.equal((await download.arrayBuffer()).byteLength, maxBytes);
  console.log(`system: uploaded and downloaded an attachment of the configured maximum ${maxBytes} bytes`);
}

function compressedPdf(text) {
  const stream = deflateSync('BT /F1 14 Tf 50 700 Td (' + text + ') Tj ET').toString('latin1');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.7\n';
  const offsets = ['0000000000 65535 f \n'];
  for (const [index, object] of objects.entries()) {
    offsets.push(String(pdf.length).padStart(10, '0') + ' 00000 n \n');
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const start = pdf.length;
  pdf += `xref\n0 ${offsets.length}\n${offsets.join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

async function siteWorkers() {
  await login();
  await request('/api/auth/admin/verify', 204, {method: 'POST', body: {password}});
  const state = JSON.parse(await readFile(statePath));
  const detection = '/api/admin/security-detect';
  const {documents} = await (await request(detection + '/capabilities', 200)).json();
  assert.equal(documents, true, 'the installation must enable document extraction');
  const settings = await (await request(detection + '/settings', 200)).json();
  await request(detection + '/settings', 200, {method: 'PUT', body: {...settings, enabled: true, dlpEnabled: true}});
  const token = 'ghp_' + 'K'.repeat(36);
  const text = 'violet pebble aperture ' + token;
  const pdf = compressedPdf(text);
  assert.equal(pdf.includes(text), false, 'PDF text should require decompression');
  const form = new FormData();
  form.set('file', new Blob([pdf], {type: 'application/pdf'}), 'release-detection.pdf');
  await request(issuePath(state) + '/attachments', 201, {method: 'POST', body: form});
  await until(async () => {
    const {items} = await (await request(detection + '/alerts?kind=dlp', 200)).json();
    assert.ok(items.some(alert => alert.issueKey === state.issue && alert.evidence.classifications.includes('accessToken')),
      'expected the access-token alert for the compressed PDF');
  }, 120);
  console.log('system: extraction detected the access token inside the compressed PDF');

  const backups = '/api/admin/site-export/backups';
  const {id} = await (await request(backups, 202, {method: 'POST', body: {format: 'native'}})).json();
  const archive = backups + '/' + id;
  const {sizeBytes} = await until(async () => {
    const backup = await (await request(archive, 200)).json();
    assert.equal(backup.state, 'ready', JSON.stringify(backup));
    assert.ok(backup.encrypted && backup.verifiedAt, 'archive was not encrypted and verified');
    return backup;
  }, 180);
  const bytes = Buffer.from(await (await request(archive + '/archive', 200)).arrayBuffer());
  assert.equal(bytes.length, sizeBytes);
  assert.ok(bytes.subarray(0, 16).equals(Buffer.from('TASKCUP-BACKUP\0\x02')));
  await writeFile('/state/site-archive', bytes, {mode: 0o600});
  console.log('system: site administration created and downloaded a verified encrypted archive');
}

async function stopped() {
  for (const path of ['/api/health/ready', '/projects']) {
    const status = await fetch(endpoint + path, {signal: AbortSignal.timeout(3000)})
      .then(response => response.status, () => undefined);
    assert.ok(status === undefined || [502, 503, 504].includes(status), `Taskcup still answers after uninstall (${status} ${path})`);
  }
  console.log('system: the Taskcup site stopped after ordinary uninstall');
}

switch (process.argv[2]) {
  case 'ready': await ready(); break;
  case 'create': await create(); break;
  case 'verify': await verify(); break;
  case 'corrupt': await corrupt(); break;
  case 'denied': await denied(); break;
  case 'allowed': await allowed(); break;
  case 'workers': await siteWorkers(); break;
  case 'stopped': await stopped(); break;
  case 'max-upload': await maxUpload(); break;
  case 'proxy-app': {
    await allowed();
    await login();
    const state = JSON.parse(await readFile(statePath));
    const issue = await (await request(issuePath(state), 200)).json();
    await corrupt();
    await updateFromSocket({id: state.project}, issue);
    await request('/api/policies/admission', 403);
    await maxUpload();
    console.log('system: proxy carried login, a subscribed WebSocket update and the maximum attachment; admission was blocked');
    break;
  }
  default: throw new Error('Unknown system probe');
}
