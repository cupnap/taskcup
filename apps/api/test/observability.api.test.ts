import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Pool, type PoolClient } from 'pg';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { OperationalAlerts } from '../src/modules/observability/alerts';
import { issueFixture, rejected, response } from './issues-fixture';
import { until, webhookReceiver, withWebhookEnv } from './fixtures/webhooks';
import { ObservabilityMonitor } from '../src/modules/observability';
import { observabilityAlertSchema } from '@taskcup/shared';
import type { z } from 'zod';

const root = '/admin/observability';
async function fixture(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  return f;
}

test('public status describes availability without queue, topology or user data', async t => {
  const f = await fixture(t);
  const res = await fetch(f.base + '/status');
  assert.match(res.headers.get('cache-control') ?? '', /no-store/);
  type Status = {status:string;checkedAt:string};
  const status = await response<Status>(res, 200);
  assert.equal(status.status, 'operational');
  assert.deepEqual(Object.keys(status).sort(),['checkedAt','status']);
  await f.db.pool.query(`INSERT INTO outbox_consumers(consumer,position) VALUES('private-durable-consumer',0)`);
  await f.db.pool.query(`INSERT INTO outbox_events(type,payload,created_at)
    VALUES('observability.logging.changed','{"component":"http","level":"warn"}',clock_timestamp()-interval '50 seconds')`);
  const monitor = f.app.get(ObservabilityMonitor);
  await monitor.refresh();
  await monitor.refresh();
  const read = async () => response<Status>(await fetch(f.base+'/status'),200);
  assert.equal((await read()).status,'degraded');
  await f.db.pool.query("DELETE FROM outbox_consumers WHERE consumer='private-durable-consumer'");
  await until(async()=>{
    await monitor.refresh();
    return (await read()).status==='operational' || undefined;
  },'live consumers catch up after the stalled checkpoint is removed');
});

test('administrators can inspect checks, diagnostics and scheduled jobs; members cannot', async t => {
  const f = await fixture(t);
  for (const path of [root, root + '/jobs']) await rejected(await f.request(f.member,path),403,'FORBIDDEN');
  const details = await response<{checks:{name:string;state:string}[];pools:{name:string}[];queues:{name:string}[]}>(await f.request(f.admin,root),200);
  assert.ok(details.checks.some(entry => entry.name === 'database' && entry.state === 'ok'));
  assert.ok(details.checks.some(entry => entry.name === 'searchIndex' && entry.state === 'ok'));
  assert.deepEqual(details.pools.map(pool => pool.name), ['database','tql']);
  assert.ok(['outbox','webhooks','mail','vcs'].every(name => details.queues.some(queue => queue.name === name)));
  const jobs = await response<{name:string;state:string}[]>(await f.request(f.admin,root + '/jobs'),200);
  assert.ok(jobs.some(job => job.name === 'outbox.maintenance'));
  const registered = new Set(jobs.map(job=>job.name));
  for (const name of ['observability.sample','retention.AuditRetention','mail.delivery','plugins.operations']) assert.ok(registered.has(name),name);
  await f.db.pool.query('ALTER INDEX query_issues_fts RENAME TO unavailable_search_index');
  await f.app.get(ObservabilityMonitor).refresh();
  const changed = await response<typeof details>(await f.request(f.admin,root),200);
  assert.equal(changed.checks.find(check=>check.name==='searchIndex')?.state,'critical');
  await response(await fetch(f.base+'/health'),200);
  await f.db.pool.query('ALTER INDEX unavailable_search_index RENAME TO query_issues_fts');
});

test('Prometheus requires a monitoring bearer, isolates scope and exports bounded request labels', async t => {
  const f = await fixture(t);
  const metrics = f.base.replace(/\/api$/, '') + '/metrics';
  assert.equal((await fetch(metrics)).status,401);
  assert.equal((await fetch(metrics,{headers:{cookie:f.admin.cookie}})).status,403);
  const secretMarker = 'секрет_' + randomUUID();
  await fetch(f.base + '/' + encodeURIComponent(secretMarker));
  const ordinary = await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{name:'Обычный токен',scopes:['read']}),201);
  assert.equal((await fetch(metrics,{headers:{authorization:'Bearer ' + ordinary.secret}})).status,403);
  await rejected(await f.request(f.member,'/profile/tokens','POST',{name:'Обход контроля',scopes:['monitoring']}),400,'TOKEN_SCOPE_FORBIDDEN');
  const account = await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Сбор метрик'}),201);
  const token = await response<{secret:string; id:string}>(await f.request(f.admin,'/service-accounts/' + account.id + '/tokens','POST',{
    name:'Сборщик метрик', scopes:['monitoring'],
  }),201);
  const headers = {authorization:'Bearer ' + token.secret};
  assert.equal((await fetch(f.base + '/projects',{headers})).status,403);
  const scraped = await fetch(metrics,{headers});
  assert.equal(scraped.status,200);
  assert.match(scraped.headers.get('content-type') ?? '', /^text\/plain/);
  const body = await scraped.text();
  for (const family of ['http_requests_total','http_request_duration_seconds_bucket','pool_connections','queue_oldest_seconds','process_event_loop_delay_seconds']) {
    assert.match(body,new RegExp('taskcup_' + family));
  }
  assert.match(body,/queue="outbox"/);
  assert.match(body,/pool="tql"/);
  for (const forbidden of [secretMarker,encodeURIComponent(secretMarker),token.secret,account.id,f.main.id]) assert.ok(!body.includes(forbidden));
  await response(await f.request(f.admin,'/admin/tokens/' + token.id,'DELETE'),204);
  assert.equal((await fetch(metrics,{headers})).status,401);
});

test('log levels validate scope and persist one audited update without echoing unknown input', async t => {
  const f = await fixture(t);
  const path = root + '/logging';
  await rejected(await f.request(f.member,path,'PATCH',{component:'http',level:'debug'}),403,'FORBIDDEN');
  for (const input of [{component:'user@example.test',level:'debug'},{component:'http',level:'мусор'}, {component:'http',level:'info',secret:'hidden'}]) {
    await rejected(await f.request(f.admin,path,'PATCH',input),400,'INVALID_INPUT');
  }
  await f.db.pool.query("UPDATE sessions SET admin_verified_until=now()+interval '5 minutes' WHERE user_id=$1",[f.admin.id]);
  const update = await response<{component:string;level:string}>(await f.request(f.admin,path,'PATCH',{component:'http',level:'debug'}),200);
  assert.deepEqual(update,{component:'http',level:'debug'});
  const items = await response<{component:string;level:string}[]>(await f.request(f.admin,path),200);
  assert.ok(items.some(entry => entry.component === 'http' && entry.level === 'debug'));
  const revision = await f.db.pool.query("SELECT level FROM observability_log_levels WHERE component='http'");
  assert.equal(revision.rows[0]?.level,'debug');
  const audit = await response<{items:{action:string; details:unknown}[]}>(await f.request(f.admin,'/admin/audit?action=observability.manage'),200);
  assert.equal(audit.items.length,1);
  assert.ok(!JSON.stringify(audit).includes('hidden'));
});

test('review: log writes and CPU captures require a verified browser session', async t => {
  const f = await fixture(t);
  const token = await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Управление журналом',scopes:['system:admin'],
  }),201);
  await f.db.pool.query('UPDATE account_security_policy SET admin_reauth_minutes=5');
  const paths = (await response<{paths:Record<string,Record<string,{security:unknown;'x-token-scopes':unknown}>>}>(
    await fetch(f.base+'/openapi.json'),200)).paths;
  for (const [path,method,body] of [
    [root+'/logging','PATCH',{component:'http',level:'warn'}],
    [root+'/profile/cpu','POST',{durationMs:100}],
  ] as const) {
    await rejected(await f.request(f.admin,path,method,body),403,'ADMIN_VERIFICATION_REQUIRED');
    await rejected(await fetch(f.base+path,{method,headers:{authorization:'Bearer '+token.secret,
      'content-type':'application/json'},body:JSON.stringify(body)}),403,'FORBIDDEN');
    const operation = paths[path]![method.toLowerCase()]!;
    assert.deepEqual(operation.security,[{cookieAuth:[]}]);
    assert.deepEqual(operation['x-token-scopes'],[]);
  }
  await f.db.pool.query("UPDATE sessions SET admin_verified_until=now()+interval '5 minutes' WHERE user_id=$1",[f.admin.id]);
  await response(await f.request(f.admin,root+'/logging','PATCH',{component:'http',level:'warn'}),200);
  await response(await f.request(f.admin,root+'/profile/cpu','POST',{durationMs:100}),200);
});

test('review: database outage preserves cached network admission and survives API restart in alert history', async t => {
  withWebhookEnv(t,{TRUSTED_PROXY_HOST:'127.0.0.1',STATUS_TRUSTED_NETWORKS:'192.0.2.0/28'});
  const admin = new Pool({connectionString:process.env.DATABASE_URL});
  const statusRequest = (url:string,headers?:RequestInit['headers']) => fetch(url,{headers,signal:AbortSignal.timeout(8000)});
  let disabledDatabase: string | undefined;
  let borrowed: PoolClient | undefined;
  function releaseBorrowed() {
    const client = borrowed;
    borrowed = undefined;
    client?.release(true);
  }
  async function restoreConnections() {
    if (!disabledDatabase) return;
    await admin.query('ALTER DATABASE '+disabledDatabase+' ALLOW_CONNECTIONS true');
    disabledDatabase = undefined;
  }
  t.after(async()=>{
    releaseBorrowed();
    try { await restoreConnections(); }
    finally { await admin.end(); }
  });
  const f = await fixture(t);
  const monitor = f.app.get(ObservabilityMonitor);
  await monitor.refresh();
  const policy = await response<Record<string,unknown>>(await f.request(f.admin,'/admin/policies'),200);
  await response(await f.request(f.admin,'/admin/policies','PUT',{...policy,ipAllowlist:['127.0.0.1']}),200);
  await response(await statusRequest(f.base+'/status'),200);
  const {createApp} = await import('../src/bootstrap');
  const cold = await createApp();
  let coldAlive = true;
  t.after(()=>coldAlive ? cold.close() : undefined);
  await cold.listen(0,'127.0.0.1');
  const coldStatus = await cold.getUrl()+'/api/status';
  borrowed = await f.db.pool.connect();
  const checkedOut = borrowed;
  const {rows:[database]} = await checkedOut.query<{name:string}>('SELECT current_database() AS name');
  const databaseName = database!.name;
  assert.match(databaseName,/^taskcup_case_[a-f0-9]+$/);
  try {
    disabledDatabase = databaseName;
    await admin.query('ALTER DATABASE '+databaseName+' ALLOW_CONNECTIONS false');
    const disconnected = new Promise<void>(resolve => checkedOut.once('end',resolve));
    await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1',[databaseName]);
    await disconnected;
    releaseBorrowed();
    await delay(5100);
    await monitor.refresh();
    const offline = await response<{status:string}>(await statusRequest(f.base+'/status',{authorization:'Bearer trk_'+ 'a'.repeat(43)}),200);
    assert.equal(offline.status,'outage');
    await rejected(await statusRequest(f.base+'/status',{'x-forwarded-for':'192.0.2.2'}),403,'FORBIDDEN');
    const unknown = await response<{error:{code:string;message:string}}>(
      await statusRequest(coldStatus,{'x-forwarded-for':'192.0.2.30'}),503);
    assert.deepEqual(unknown,{error:{code:'SERVICE_UNAVAILABLE',message:'Service unavailable'}});
    for (const remote of [undefined,'192.0.2.2']) {
      const outage = await response<{status:string}>(await statusRequest(coldStatus,remote ? {'x-forwarded-for':remote} : undefined),200);
      assert.equal(outage.status,'outage');
    }
    process.env.STATUS_TRUSTED_NETWORKS='192.0.2.0/';
    await rejected(await statusRequest(coldStatus,{'x-forwarded-for':'192.0.2.30'}),503,'SERVICE_UNAVAILABLE');
  } finally {
    releaseBorrowed();
    await restoreConnections();
    await cold.close();
    coldAlive = false;
  }
  await until(async()=>{
    await monitor.refresh();
    const {rows} = await f.db.pool.query<{opened_at:Date;resolved_at:Date}>(
      "SELECT opened_at,resolved_at FROM observability_alerts WHERE check_name='database' AND resolved_at IS NOT NULL");
    return rows.length===1 && rows[0]!.resolved_at>=rows[0]!.opened_at;
  },'database incident recorded after recovery');
  const replica = await createApp();
  try {
    await replica.listen(0,'127.0.0.1');
    await replica.get(ObservabilityMonitor).refresh();
    const restarted = await response<{items:{check:string}[]}>(await statusRequest(await replica.getUrl()+'/api'+root+'/alerts?state=resolved',
      {cookie:f.admin.cookie}),200);
    assert.ok(restarted.items.some(row=>row.check==='database'));
  } finally { await replica.close(); }
});

test('review: a newer healthy sample on A cannot hide an older critical sample on B', async t => {
  const f = await fixture(t);
  await f.app.get(ObservabilityMonitor).refresh();
  const alerts = f.app.get(OperationalAlerts);
  const a=randomUUID(), b=randomUUID(), at=Date.now()+1000;
  const sample=(replica:string,stamp:number,state:'ok'|'critical')=>
    alerts.reconcile(new Date(stamp).toISOString(),[],[{name:'eventLoop',state}],replica);
  await sample(a,at+1,'ok');
  await sample(b,at,'critical');
  await sample(b,at-1,'ok');
  assert.equal((await f.db.pool.query('SELECT FROM observability_replica_samples WHERE replica_id=$1',[b])).rowCount,1);
  const opened = await f.db.pool.query(
    "SELECT severity FROM observability_alerts WHERE check_name='eventLoop' AND resolved_at IS NULL");
  assert.deepEqual(opened.rows,[{severity:'critical'}]);
});

test('review: fluctuating severity generates one open delivery and rate-limited severity deliveries', async t => {
  withWebhookEnv(t,{WEBHOOK_SUBSCRIPTION_CONCURRENCY:'1'});
  const f = await fixture(t);
  const receiver = await webhookReceiver(t,({reply})=>reply.writeHead(204).end());
  await response(await f.request(f.admin,'/admin/webhooks','POST',{
    name:'События диагностики',url:receiver.url,events:['observability.alert.changed'],
  }),201);
  await f.app.get(ObservabilityMonitor).refresh();
  const alerts = f.app.get(OperationalAlerts);
  const replica=randomUUID(), at=Date.now()+1000;
  for (const [seconds,state] of [[0,'warning'],[10,'critical'],[20,'warning'],[30,'critical'],[40,'warning'],[70,'critical'],[80,'ok']] as const) {
    await alerts.reconcile(new Date(at+seconds*1000).toISOString(),[{name:'mail',state}],[],replica);
  }
  const expected = ['open','severityChanged','severityChanged','resolved'];
  const {rows} = await f.db.pool.query<{state:string}>(`SELECT payload->>'state' AS state FROM outbox_events
    WHERE type='observability.alert.changed' AND payload->>'check'='mail' ORDER BY position`);
  assert.deepEqual(rows.map(row=>row.state),expected);
  const objects = await until(()=>{
    const deliveries = receiver.requests.flatMap(request=>request.body.objects)
      .filter(object=>object.kind==='observability-alert').filter(object=>object.check==='mail');
    return deliveries.length===expected.length ? deliveries : undefined;
  },'local alert webhook deliveries');
  assert.deepEqual(objects.map(object=>object.state).sort(),[...expected].sort());
  assert.equal(new Set(objects.map(object=>object.id)).size,1);
});

test('alerts retain a single occurrence during concurrent acknowledgement and hide unknown IDs', async t => {
  // Leave room for startup workers and fixture writes while exercising the mail alert.
  const previousPoolSize = process.env.DATABASE_POOL_SIZE;
  process.env.DATABASE_POOL_SIZE = '32';
  t.after(() => {
    if (previousPoolSize === undefined) delete process.env.DATABASE_POOL_SIZE;
    else process.env.DATABASE_POOL_SIZE = previousPoolSize;
  });
  const f = await fixture(t);
  const path = root + '/alerts';
  await rejected(await f.request(f.member,path),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,path + '?limit=00000'),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,path + '/мусор/acknowledge','POST'),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,path + '/' + randomUUID() + '/acknowledge','POST'),404,'NOT_FOUND');
  type Alert = z.infer<typeof observabilityAlertSchema>;
  const list = async (state?: string) => response<{items:Alert[]}>(await f.request(f.admin,path+(state ? '?state='+state : '')),200);
  const monitor = f.app.get(ObservabilityMonitor);
  await monitor.refresh();
  assert.deepEqual((await list()).items,[]);
  const delivery = (await f.db.pool.query<{id:string}>(`INSERT INTO mail_delivery(user_id,state,completed_at,test_to)
    VALUES($1,'failed',clock_timestamp(),'private@example.test') RETURNING id`,[f.member.id])).rows[0]!;
  await Promise.all([monitor.refresh(),monitor.refresh()]);
  await monitor.refresh();
  const opened = (await list('open')).items;
  assert.equal(opened.length,1);
  const [alert] = opened;
  assert.equal(alert!.check,'mail');
  const acknowledge = async () => response<Alert>(await f.request(f.admin,path+'/'+alert!.id+'/acknowledge','POST'),200);
  const [left,right] = await Promise.all([acknowledge(),acknowledge()]);
  assert.ok(left.acknowledgedAt);
  assert.deepEqual(left,right);
  assert.equal((await list('acknowledged')).items.length,1);
  await f.db.pool.query('DELETE FROM mail_delivery WHERE id=$1',[delivery.id]);
  await monitor.refresh();
  const resolved = (await list('resolved')).items;
  assert.equal(resolved[0]?.id,alert!.id);
  assert.ok(resolved[0]?.resolvedAt);
  assert.ok(!JSON.stringify(resolved).includes('private@example.test'));
  const {rows} = await f.db.pool.query<{state:string}>(`SELECT payload->>'state' AS state FROM outbox_events
    WHERE type='observability.alert.changed' AND payload->>'id'=$1 ORDER BY position`,[alert!.id]);
  assert.deepEqual(rows.map(row=>row.state),['open','acknowledged','resolved']);
});

test('support bundle and profiling respond only to diagnostics administrators', async t => {
  const f = await fixture(t);
  for (const path of ['/support','/profile']) await rejected(await f.request(f.member,root + path),403,'FORBIDDEN');
  const bundle = await f.request(f.admin,root + '/support');
  assert.equal(bundle.status,200);
  assert.match(bundle.headers.get('content-type') ?? '', /^application\/zip/);
  const bytes = Buffer.from(await bundle.arrayBuffer());
  assert.equal(bytes.subarray(0,4).toString('hex'),'504b0304');
  assert.ok(!bytes.includes(f.main.id));
  const profile = await response<{runtime:unknown}>(await f.request(f.admin,root + '/profile'),200);
  assert.ok(profile.runtime);
});

test('BI pipeline validates project selection and exposes an asynchronous export only to its current owner', async t => {
  const f = await fixture(t);
  const path = root + '/exports';
  await rejected(await f.request(f.member,path,'POST',{}),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,path,'POST',{projectIds:['чужое']}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,path,'POST',{projectIds:[randomUUID()]}),404,'NOT_FOUND');
  const queued = await response<{id:string;state:string}>(await f.request(f.admin,path,'POST',{projectIds:[f.main.id]}),201);
  assert.equal(queued.state,'queued');
  const jobs = await response<{items:{id:string}[]}>(await f.request(f.admin,path),200);
  assert.ok(jobs.items.some(job => job.id === queued.id));
});


test('diagnostic webhooks require system access and publish only the export owner’s jobs', async t => {
  withWebhookEnv(t);
  const f = await fixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.outsider.id]);
  const receiver = await webhookReceiver(t,({reply})=>reply.writeHead(204).end());
  const events = ['observability.alert.changed','observability.logging.changed','observability.export.changed'];
  const input = {name:'Диагностика склада',url:receiver.url,events};
  await rejected(await f.request(f.admin,'/projects/'+f.main.id+'/webhooks','POST',input),400,'WEBHOOK_EVENT_SCOPE');
  await response(await f.request(f.admin,'/admin/webhooks','POST',{...input,url:receiver.url+'/admin'}),201);
  const outsider = await response<{item:{id:string}}>(await f.request(f.outsider,'/admin/webhooks','POST',{...input,url:receiver.url+'/second'}),201);
  await f.db.pool.query("UPDATE sessions SET admin_verified_until=now()+interval '5 minutes' WHERE user_id=$1",[f.admin.id]);
  await response(await f.request(f.admin,root+'/logging','PATCH',{component:'outbox',level:'debug'}),200);
  const job = await response<{id:string}>(await f.request(f.admin,root+'/exports','POST',{
    projectIds:[f.main.id],runAt:new Date(Date.now()+30_000).toISOString(),
  }),201);
  await until(()=>receiver.requests.length===3 || undefined,'diagnostic webhook deliveries');
  const logs = receiver.requests.filter(request=>request.body.event===events[1]);
  assert.equal(logs.length,2);
  assert.deepEqual(logs[0]!.body.objects,[{kind:'observability-logging',component:'outbox',level:'debug'}]);
  const exports = receiver.requests.filter(request=>request.body.event===events[2]);
  assert.deepEqual(exports.map(request=>request.path),['/admin']);
  assert.deepEqual(exports[0]!.body.objects,[{kind:'observability-export',id:job.id,state:'queued'}]);
  const journal = await response<{items:{eventType:string}[]}>(await f.request(f.outsider,'/admin/webhooks/'+outsider.item.id+'/deliveries'),200);
  assert.deepEqual(journal.items.map(entry=>entry.eventType),[events[1]]);
});

test('OTLP sends registered routes and status without request paths, headers or query values', async t => {
  const payloads: string[] = [];
  const collector = createServer((req,res)=>{
    assert.equal(req.url,'/v1/traces');
    const chunks: Buffer[] = [];
    req.on('data',(chunk:Buffer)=>chunks.push(chunk));
    req.on('end',()=>{ payloads.push(Buffer.concat(chunks).toString()); res.writeHead(200,{'content-type':'application/json'}).end('{}'); });
  });
  await new Promise<void>(resolve=>collector.listen(0,'127.0.0.1',resolve));
  const address = collector.address();
  assert.ok(address && typeof address==='object');
  const settings = {OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:'http://127.0.0.1:'+address.port+'/v1/traces',OTEL_TRACES_SAMPLER_ARG:'1'};
  for (const [key,value] of Object.entries(settings)) {
    const old = process.env[key];
    process.env[key]=value;
    t.after(()=>{ if (old===undefined) delete process.env[key]; else process.env[key]=old; });
  }
  t.after(async()=>{ collector.closeAllConnections(); await new Promise<void>(resolve=>collector.close(()=>resolve())); });
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:''});
  const f = await fixture(t);
  await response(await f.request(f.admin,root),200);
  await delay(5400);
  assert.equal(payloads.length,0,'collector must receive nothing until its CIDR is permitted');
  process.env.OUTBOUND_ALLOWLIST='127.0.0.1/32';
  await response(await f.request(f.admin,root),200);
  const marker = 'diagnostic-secret-'+randomUUID();
  await response(await fetch(f.base+'/'+marker+'?secret='+marker,{headers:{'user-agent':marker}}),404);
  const trace = await until(()=>payloads.find(value=>value.includes('http.route') && value.includes('taskcup-api')),'local OTLP trace batch',12_000);
  assert.ok(trace);
  assert.ok(trace.includes('http.response.status_code'));
  assert.ok(trace.includes('/api/admin/observability'));
  for (const text of [marker,f.main.id,f.admin.cookie,'http.request.header','url.query','server.address']) assert.ok(!trace.includes(text),text);
});
