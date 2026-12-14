import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {appendFile,readFile,readdir,writeFile} from 'node:fs/promises';
import {request as httpsRequest} from 'node:https';
import {setTimeout as delay} from 'node:timers/promises';

const origin = process.env.APP_ORIGIN;
let cookie = '';
async function request(path,status,{method='GET',body,headers={},url=origin}={}) {
  const result = await fetch(url+path,{
    method, headers:{origin,'x-taskcup-request':'1',...cookie&&{cookie},...headers,
      ...body&&{'content-type':'application/json'}},
    body:body === undefined ? undefined : JSON.stringify(body),signal:AbortSignal.timeout(6000),
  });
  assert.equal(result.status,status,path+' '+await result.clone().text());
  return result;
}

async function until(work) {
  let error;
  for (let i=0;i<60;i++) {
    try { return await work(); } catch (caught) { error=caught; }
    await delay(200);
  }
  throw error;
}

async function protocol(maxVersion) {
  const ca = await readFile(process.env.NODE_EXTRA_CA_CERTS);
  return new Promise((resolve,reject)=>{
    const req = httpsRequest(origin+'/api/health/ready',{minVersion:'TLSv1',maxVersion,ca,timeout:3000},res=>{
      resolve(res.socket.getProtocol());
      res.resume();
    });
    req.on('timeout',()=>req.destroy(Error('HTTPS handshake timeout')));
    req.on('error',reject);
    req.end();
  });
}

async function polling() {
  const path = '/socket.io/?EIO=4&transport=polling';
  const handshake = await request(path,200);
  const affinity = handshake.headers.getSetCookie().find(value=>value.startsWith('taskcup_affinity='));
  assert.ok(affinity?.includes('Secure') && affinity.includes('HttpOnly'));
  const open = await handshake.text();
  assert.equal(open[0],'0');
  const {sid} = JSON.parse(open.slice(1));
  const accepted = await fetch(origin+path+'&sid='+encodeURIComponent(sid),{
    method:'POST',headers:{origin,cookie:affinity.split(';',1)[0],'content-type':'text/plain'},
    body:'1',signal:AbortSignal.timeout(3000),
  });
  assert.equal(accepted.status,200,await accepted.text());
}

async function sharedAttachment(issue) {
  const content = Buffer.from('Отгрузка согласована. Сверить пломбы при передаче.','utf8');
  const form = new FormData();
  form.append('file',new Blob([content],{type:'text/plain'}),'Контрольный талон.txt');
  const path = '/api/issues/'+issue+'/attachments';
  const headers = {origin,cookie,'x-taskcup-request':'1'};
  const upload = await fetch('http://api-a:3000'+path,{
    method:'POST',headers,body:form,signal:AbortSignal.timeout(3000),
  });
  assert.equal(upload.status,201,await upload.clone().text());
  const {id} = await upload.json();
  const download = await fetch('http://api-b:3000'+path+'/'+id,{headers,signal:AbortSignal.timeout(3000)});
  assert.equal(download.status,200,await download.clone().text());
  assert.deepEqual(Buffer.from(await download.arrayBuffer()),content);
}

async function provisions() {
  await until(()=>request('/api/health/ready',200));
  const redirect = await fetch('http://edge:8080/projects?tab=work',{redirect:'manual'});
  assert.equal(redirect.status,308);
  assert.equal(redirect.headers.get('location'),origin+'/projects?tab=work');
  assert.equal(await protocol('TLSv1.2'),'TLSv1.2');
  await assert.rejects(protocol('TLSv1.1'));
  await polling();
  const document = await request('/projects',200);
  assert.equal(document.headers.get('cache-control'),'no-store');
  assert.match(document.headers.get('strict-transport-security'),/max-age=31536000/);
  const main = /src="(\/assets\/index-[^"]+\.js)"/.exec(await document.text())?.[1];
  assert.ok(main,'production HTML references hashed assets');
  const asset = await request(main,200,{method:'HEAD'});
  assert.match(asset.headers.get('cache-control'),/max-age=31536000, immutable/);
  assert.match(asset.headers.get('content-type'),/^application\/javascript/);
  assert.equal((await request('/assets/archive-OxY9qPjb.js',200)).headers.get('cache-control'),
    'private, max-age=31536000, immutable');
  assert.equal((await request('/assets/missing-OxY9qPjb.js',404)).headers.get('cache-control'),'no-store');
  assert.equal((await request('/frame-policy.js',200)).headers.get('cache-control'),'no-store');
  const frame = await request('/attachment-frame?kind=pdf',200);
  assert.match(frame.headers.get('content-security-policy'),/script-src 'nonce-[^']+'/);
  assert.match(frame.headers.get('content-security-policy'),/sandbox allow-scripts/);

  const email = 'cluster-admin@example.test';
  const password = 'Реплики Taskcup: сверка 77, муфта и пятница!';
  await request('/api/auth/setup',201,{method:'POST',body:{email,password,name:'Release administrator',
    setupCode:process.env.TASKCUP_SETUP_CODE}});
  const login = await request('/api/auth/login',200,{method:'POST',body:{email,password}});
  const authCookies = login.headers.getSetCookie();
  assert.match(authCookies.join(' '),/; Secure/i);
  cookie = authCookies.map(value=>value.split(';',1)[0]).join('; ');
  await writeFile('/monitor/session',cookie,{mode:0o600});
  const project = await request('/api/projects',201,{method:'POST',body:{key:'CLST',name:'Кластерная доставка'}});
  const {id} = await project.json();
  const {key} = await (await request('/api/projects/'+id+'/issues',201,{method:'POST',
    body:{title:'Сверить реестр отгрузки после смены узла'}})).json();
  await sharedAttachment(key);
  await writeFile('/monitor/issue',key);
  await writeFile('/monitor/project',id);
  await assertReleases(['smoke-a','smoke-a']);
  await request('/.well-known/oauth-authorization-server',200);
  console.log('TLS 1.2+, HTTPS redirect, immutable old assets, frame policy, OAuth metadata, Engine.IO affinity and shared attachments');
}

async function assertReleases(expected) {
  const result = await request('/api/admin/cluster',200);
  const {nodes} = await result.json();
  assert.deepEqual(nodes.filter(node=>node.state==='ready').map(node=>node.release).sort(),expected);
}

// Create and then edit an issue, recording the expected final state for the
// database and cross-release checks after the rollout.
async function writeIssue(log,label,url=origin) {
  const project = await readFile('/monitor/project','utf8');
  const created = await (await request('/api/projects/'+project+'/issues',201,{method:'POST',url,
    body:{title:label+': создано'}})).json();
  const title = label+': сверено';
  const edited = await (await request('/api/issues/'+created.key,200,{method:'PATCH',url,body:{title}})).json();
  assert.equal(edited.title,title);
  await appendFile('/monitor/writes-'+log+'.jsonl',JSON.stringify({key:created.key,title})+'\n');
}

async function monitor() {
  cookie = await readFile('/monitor/session','utf8');
  const issue = await readFile('/monitor/issue','utf8');
  const path = '/api/issues/'+issue;
  let checks = 0;
  let migrationChecked = false;
  let migrationWrites = 0;
  while (!existsSync('/monitor/finished')) {
    const migrating = existsSync('/monitor/migrating');
    assert.equal((await (await request(path,200)).json()).key,issue);
    await writeIssue('monitor','Запись под обновлением '+checks);
    if (migrating) migrationWrites++;
    if (migrating && !migrationChecked) {
      await writeFile('/monitor/migration-checked','');
      migrationChecked = true;
    }
    await request('/assets/archive-OxY9qPjb.js',200,{method:'HEAD'});
    checks++;
    if (checks===1) await writeFile('/monitor/running','');
    await delay(75);
    assert.ok(checks<500,'rolling test exceeded deadline');
  }
  assert.ok(checks>=10,'traffic continued throughout replacement');
  assert.ok(migrationChecked && migrationWrites>0,'live issue reads and writes reached the previous release during the pending migration');
  await assertReleases(['smoke-a','smoke-b']);
  for (const replica of ['api-a','api-b']) {
    assert.equal((await (await request(path,200,{url:'http://'+replica+':3000'})).json()).key,issue);
  }
  console.log('Rolling migration, mixed API releases and web replacement succeeded during '+checks+' authenticated issue and asset request pairs');
}

// Both replicas write directly: after the expand migration both still run the
// previous release; after the switch api-a runs the new one and api-b the old.
async function replicaWrites(phase) {
  cookie = await readFile('/monitor/session','utf8');
  for (const replica of ['api-a','api-b'])
    await writeIssue(phase,'Запись '+phase+' через '+replica,'http://'+replica+':3000');
  console.log('Both replicas created and edited issues in the '+phase+' schema phase');
}

// Every recorded write reads back identically through both releases.
async function crossRead() {
  cookie = await readFile('/monitor/session','utf8');
  const files = (await readdir('/monitor')).filter(name=>/^writes-[a-z]+\.jsonl$/.test(name));
  const writes = (await Promise.all(files.map(name=>readFile('/monitor/'+name,'utf8'))))
    .flatMap(text=>text.split('\n').filter(Boolean).map(line=>JSON.parse(line)));
  for (const {key,title} of writes)
    for (const replica of ['api-a','api-b'])
      assert.equal((await (await request('/api/issues/'+key,200,{url:'http://'+replica+':3000'})).json()).title,title);
  console.log('Both releases read '+writes.length+' issues written during and after the rollout');
}

async function denied() {
  const headers = {accept:'text/html','accept-language':'ru','x-forwarded-for':'192.0.2.44'};
  const response = await until(()=>request('/projects',403,{headers}));
  assert.match(await response.text(),/Доступ из этой сети закрыт/);
  await until(()=>request('/api/projects',403,{headers}));
  assert.equal((await request('/api/health/ready',200)).headers.get('cache-control'),'no-store');
  console.log('TLS edge discards spoofed client IP and the frontend respects the production allowlist');
}

async function primeStatus() {
  for (const node of ['api-a','api-b']) {
    const status = await fetch('http://'+node+':3000/api/status',{method:'HEAD',signal:AbortSignal.timeout(3000)});
    assert.equal(status.status,200);
  }
}

async function outage() {
  await until(async()=>{
    const protectedRoute = await request('/api/projects',503);
    assert.equal(protectedRoute.headers.get('retry-after'),'1');
    assert.equal((await protectedRoute.json()).error.code,'SERVICE_UNAVAILABLE');
  });
  await until(()=>request('/api/health/ready',503));
  await request('/api/health/live',200);
  await until(async()=>{
    const status = await request('/api/status',200);
    assert.equal((await status.json()).status,'outage');
  });
  await request('/status',200);
  await request('/projects',503,{headers:{accept:'text/html'}});
  console.log('PostgreSQL loss removes API readiness and denies product access while liveness and public status remain available');
}

async function readinessSpike() {
  await request('/api/health/ready',200);
  await writeFile('/monitor/spike-running','');
  const until = performance.now()+6000;
  let checks = 0;
  let pausedChecks = 0;
  let slowest = 0;
  while (performance.now()<until) {
    if (existsSync('/monitor/spike-paused') && !existsSync('/monitor/spike-resumed')) pausedChecks++;
    const started = performance.now();
    await request('/api/health/ready',200);
    slowest = Math.max(slowest,performance.now()-started);
    checks++;
    await delay(100);
  }
  assert.ok(pausedChecks>0 || slowest>=1200,'readiness probes overlapped the injected database pause');
  console.log('Readiness stayed healthy across a PostgreSQL delay: '+checks+' checks, slowest '+Math.round(slowest)+' ms');
}

async function recovered() {
  await until(()=>request('/api/health/ready',200));
  cookie = await readFile('/monitor/session','utf8');
  await until(()=>request('/api/projects',200));
  console.log('API readiness and authenticated access recover after PostgreSQL resumes');
}

async function cdn() {
  const app = '/app/dist/';
  const html = await readFile(app+'index.html','utf8');
  assert.match(html,/src="https:\/\/static\.example\.test\/assets\/index-[^"]+\.js"/);
  assert.match(html,/href="https:\/\/static\.example\.test\/assets\/index-[^"]+\.css"/);
  assert.match(html,/src="\/frame-policy\.js"/);
  const scripts = await readdir(app+'assets');
  const index = scripts.find(name=>/^index-.*\.js$/.test(name));
  const main = await readFile(app+'assets/'+index,'utf8');
  assert.match(main,/new URL\("\/assets\/proof\.worker-[^"]+\.js",location\.origin\)/);
  console.log('CDN build rewrites immutable JS/CSS and retains same-origin shell and login worker');
}

const mode = process.argv[2] ?? 'provisions';
if (mode==='provisions') await provisions();
else if (mode==='monitor') await monitor();
else if (mode==='denied') await denied();
else if (mode==='write') await replicaWrites(process.argv[3]);
else if (mode==='cross-read') await crossRead();
else if (mode==='prime-status') await primeStatus();
else if (mode==='readiness-spike') await readinessSpike();
else if (mode==='outage') await outage();
else if (mode==='recovered') await recovered();
else if (mode==='cdn') await cdn();
else throw Error('Unknown smoke test mode');
