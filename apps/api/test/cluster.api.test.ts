import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { ClusterStatus, CustomFieldDefinition, DeliveredEvent, Issue, ObservabilityClusterHealth, Page } from '@taskcup/shared';
import { io } from 'socket.io-client';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/bootstrap';
import { ClusterMembership } from '../src/core/cluster';
import { issueFixture, rejected, response } from './issues-fixture';
import { until, withWebhookEnv } from './fixtures/webhooks';

const path = '/admin/cluster';
type Snapshot = {
  nodes: {id:string; state:string; release:string; lastSeenAt:string}[];
  database: {major:number; writable:boolean};
};

test('cluster topology requires system administration and shows both API replicas during a restart', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  assert.equal((await fetch(f.base+path)).status,401);
  await rejected(await f.request(f.viewer,path),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,path+'?node=неизвестный'),400,'INVALID_INPUT');
  const readToken = await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Права чтения задач',scopes:['read'],
  }),201);
  const adminToken = await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Диагностика кластера',scopes:['system:admin'],
  }),201);
  const authorized = (secret:string) => fetch(f.base+path,{headers:{authorization:'Bearer '+secret}});
  await rejected(await authorized(readToken.secret),403,'FORBIDDEN');
  assert.equal((await response<Snapshot>(await authorized(adminToken.secret),200)).nodes.length,1);

  const oldRelease = process.env.TASKCUP_RELEASE_VERSION;
  const newRelease = oldRelease==='2.7.1' ? '2.7.2' : '2.7.1';
  process.env.TASKCUP_RELEASE_VERSION = newRelease;
  const second = await createApp().finally(()=>{
    if (oldRelease===undefined) delete process.env.TASKCUP_RELEASE_VERSION;
    else process.env.TASKCUP_RELEASE_VERSION = oldRelease;
  });
  let closed = false;
  t.after(async () => { if (!closed) await second.close(); });
  await second.listen(0,'127.0.0.1');
  const origin = await second.getUrl();
  const read = async () => response<Snapshot>(await f.request(f.admin,path),200);
  const active = await read();
  assert.deepEqual(active.database,{major:17,writable:true});
  assert.equal(active.nodes.length,2);
  assert.equal(new Set(active.nodes.map(node=>node.id)).size,2);
  assert.deepEqual(new Set(active.nodes.map(node=>node.release)),new Set([oldRelease ?? 'development',newRelease]));
  assert.ok(active.nodes.every(node=>node.state==='ready' && node.release && Date.parse(node.lastSeenAt)>0));
  assert.deepEqual(await response(await fetch(origin+'/api/health/live'),200),{status:'ok'});
  assert.deepEqual(await response(await fetch(origin+'/api/health/ready'),200),{status:'ok'});
  await second.close();
  closed = true;
  const stopped = await read();
  assert.deepEqual(stopped.nodes.map(node=>node.state).sort(),['draining','ready']);
  await response(await fetch(f.base+'/health/ready'),200);
  await f.app.get(ClusterMembership).beginDrain();
  await rejected(await fetch(f.base+'/health/ready'),503,'SERVICE_UNAVAILABLE');
  await response(await fetch(f.base+'/health/live'),200);
});

test('cluster diagnostics mark an expired heartbeat unavailable and omit expired history', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await response(await f.request(f.admin,path),200);
  const {rows:[ids]} = await f.db.pool.query<{stale:string;expired:string}>(
    `WITH stale AS (
      INSERT INTO cluster_nodes(release,started_at,seen_at,state)
        VALUES('1.2.3',now()-interval '5 minutes',now()-interval '1 minute','ready') RETURNING id
     ), expired AS (
      INSERT INTO cluster_nodes(release,started_at,seen_at,state)
        VALUES('1.2.2',now()-interval '3 days',now()-interval '2 days','ready') RETURNING id
     ) SELECT stale.id AS stale,expired.id AS expired FROM stale,expired`,
  );
  const snapshot = await response<Snapshot>(await f.request(f.admin,path),200);
  assert.equal(snapshot.nodes.find(node=>node.id===ids!.stale)?.state,'unreachable');
  assert.ok(snapshot.nodes.every(node=>node.id!==ids!.expired));
});

test('IMAP and Git reclaim interrupted jobs when the scheduler lease expires', async t => {
  withWebhookEnv(t,{TASKCUP_SCHEDULER_LEASE_MS:'4000'});
  const f = await issueFixture(t);
  const incumbent = randomUUID();
  await f.db.pool.query(`UPDATE scheduler_leases SET node_id=$1,generation=generation+1,
    expires_at=clock_timestamp()+interval '3 seconds' WHERE name IN ('mail.incoming','vcs.jobs')`,[incumbent]);
  const mailbox = await f.db.pool.query<{id:string}>(`INSERT INTO mail_inbox_handlers(project_id,host,port,username,address,folder,error_folder,
    interval_seconds,enabled,create_issue,comment_on_reply,unknown_sender,require_authentication,sender_limit_per_hour,check_id,lease_id,lease_until)
    VALUES($1,'localhost',993,'delivery','delivery@example.test','INBOX','Errors',60,false,true,true,'reject',false,20,gen_random_uuid(),
      gen_random_uuid(),clock_timestamp()+interval '1 minute') RETURNING id`,[f.main.id]);
  const connection = await f.db.pool.query<{id:string}>(`INSERT INTO vcs_connections(name,provider,base_url)
    VALUES('Резервное зеркало','gitlab','http://127.0.0.1:1') RETURNING id`);
  // Missing credentials yield a deterministic local result after takeover.
  await f.db.pool.query(`INSERT INTO vcs_jobs(connection_id,kind,status,next_at,lease,attempts)
    VALUES($1,'check','running',clock_timestamp()+interval '2 minutes',gen_random_uuid(),1)`,[connection.rows[0]!.id]);
  const read = async () => (await f.db.pool.query<{mail:number;git:string;attempts:number;error:string|null}>(`SELECT
    (SELECT count(*)::int FROM mail_inbox_logs WHERE handler_id=$1) AS mail,
    status AS git,attempts,error FROM vcs_jobs WHERE connection_id=$2 AND kind='check'`,
  [mailbox.rows[0]!.id,connection.rows[0]!.id])).rows[0]!;
  await delay(800);
  assert.deepEqual(await read(),{mail:0,git:'running',attempts:1,error:null});
  await until(async () => {
    const state = await read();
    return state.mail===1 && state.git==='failed' ? state : undefined;
  },'both schedulers reclaim interrupted work',15_000);
  await delay(900);
  assert.deepEqual(await read(),{mail:1,git:'failed',attempts:2,error:'VCS_CONFIG'});
});

test('session, token and project revocation apply to HTTP and live sockets on the other replica', async t => {
  const f = await issueFixture(t);
  const other = await createApp();
  t.after(()=>other.close());
  await other.listen(0,'127.0.0.1');
  const origin = await other.getUrl();
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Проверка прав между узлами'}),201);
  const route = '/api/issues/'+issue.key;
  const read = (headers:HeadersInit) => fetch(origin+route,{headers});
  const token = await response<{id:string;secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Токен для второго узла',scopes:['read'],
  }),201);
  const bearer = {authorization:'Bearer '+token.secret};
  await response(await read(bearer),200);
  await response(await f.request(f.member,'/profile/tokens/'+token.id,'DELETE'),204);
  await rejected(await read(bearer),401,'UNAUTHENTICATED');
  await response(await read({cookie:f.member.cookie}),200);
  const client = io(origin,{
    transports:['websocket'],autoConnect:false,reconnection:false,timeout:2000,
    extraHeaders:{cookie:f.viewer.cookie,origin:'http://taskcup.test'},
  });
  t.after(()=>{client.disconnect();});
  await new Promise<void>((resolve,reject)=>client.once('connect',resolve).once('connect_error',reject).connect());
  assert.deepEqual(await client.timeout(2000).emitWithAck('project.subscribe',{projectId:f.main.id}),{ok:true});
  const seen = new Set<string>();
  client.on('project.event',(event:DeliveredEvent)=>{
    if (event.type==='issue.created') seen.add(event.payload.issueId);
  });
  const before = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'До исключения из проекта'}),201);
  await until(()=>seen.has(before.id) || undefined,'socket receives an authorized event');
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/members/'+f.viewer.id,'DELETE'),204);
  await rejected(await read({cookie:f.viewer.cookie}),404,'NOT_FOUND');
  const after = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'После исключения из проекта'}),201);
  await delay(1500);
  assert.equal(seen.has(after.id),false);
  await response(await f.request(f.member,'/auth/logout','POST',{}),204);
  await rejected(await read({cookie:f.member.cookie}),401,'UNAUTHENTICATED');
});

test('malformed cluster and health requests never expose a server error', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  for (const [method,url] of [
    ['GET',path+'?node[]=a'],['GET',path+'?%ff=1'],['GET',path+'?a=%ff'],['GET',path+'/%00'],
    ['GET',path+'/неизвестный'],['POST',path],['DELETE',path],['HEAD',path],
    ['GET',path+'?'+ 'x='.padEnd(9000,'я')],['GET','/health/ready?x=1'],['GET','/health/live?x[]=1'],
    ['POST','/health/ready'],['GET','/health/ready/'],['GET','/HEALTH/LIVE'],
    ['GET','/health/%2e%2e'],['GET','/health'],['PUT','/health/live'],
  ]) {
    const result = await f.request(f.admin,url!,method);
    assert.ok(result.status<500,`${method} ${url!.slice(0,60)}: ${result.status}`);
    assert.doesNotMatch(await result.text(),/cluster\.ts|\bat \w+ \(/);
  }
});

test('an expired draining node is stopped and only an administrator can forget it', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const id = randomUUID();
  await f.db.pool.query(`INSERT INTO cluster_nodes(id,release,started_at,seen_at,state)
    VALUES($1,'previous',now()-interval '1 day',now()-interval '30 seconds','draining')`,[id]);
  const read = async () => response<ClusterStatus>(await f.request(f.admin,path),200);
  assert.equal((await read()).nodes.find(node=>node.id===id)?.state,'stopped');
  await rejected(await f.request(f.viewer,path+'/'+id,'DELETE'),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,path+'/мусор','DELETE'),400,'INVALID_INPUT');
  const active = (await read()).nodes.find(node=>node.state==='ready')!.id;
  await rejected(await f.request(f.admin,path+'/'+active,'DELETE'),409,'CONFLICT');
  await response(await f.request(f.admin,path+'/'+id,'DELETE'),204);
  await rejected(await f.request(f.admin,path+'/'+id,'DELETE'),404,'NOT_FOUND');
  assert.ok((await read()).nodes.every(node=>node.id!==id));
  assert.equal((await f.db.pool.query("SELECT object_id FROM audit_entries WHERE action='cluster.manage'")).rows[0]?.object_id,id);
});

test('two replicas expose their own metric labels and the same heartbeat diagnostics and leaders', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const other = await createApp();
  t.after(()=>other.close());
  await other.listen(0,'127.0.0.1');
  const origin = await other.getUrl();
  const account = await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Сбор метрик двух узлов'}),201);
  const token = await response<{secret:string}>(await f.request(f.admin,'/service-accounts/'+account.id+'/tokens','POST',{
    name:'Сборщик мониторинга',scopes:['monitoring'],
  }),201);
  const readFrom = async (base:string) => response<ObservabilityClusterHealth>(await fetch(base+'/api/admin/observability',{
    headers:{cookie:f.admin.cookie},
  }),200);
  const home = new URL(f.base).origin;
  const a = await readFrom(home);
  const b = await readFrom(origin);
  assert.equal(a.nodes.length,2);
  const byId = (snapshot:ObservabilityClusterHealth) => snapshot.nodes.map(node=>node.id).sort();
  const ids = byId(a);
  assert.deepEqual(byId(b),ids);
  assert.ok(a.nodes.every(({diagnostics:d})=>d && d.databaseLatencyMs!==null && d.runtime.rssBytes>0 &&
    d.inFlight>=0 && d.pools.length===2 && d.jobs.some(job=>job.name==='mail.incoming')));
  assert.deepEqual(a.leaders.map(leader=>leader.name),['mail.incoming','vcs.jobs']);
  assert.ok(a.leaders.every(leader=>ids.includes(leader.nodeId)));
  assert.deepEqual(b.leaders.map(leader=>[leader.name,leader.nodeId]),a.leaders.map(leader=>[leader.name,leader.nodeId]));
  const scraped = [];
  for (const node of [home,origin]) {
    const res = await fetch(node+'/metrics',{headers:{authorization:'Bearer '+token.secret}});
    assert.equal(res.status,200);
    const lines = (await res.text()).split('\n').filter(line=>line.startsWith('taskcup_'));
    assert.ok(lines.length>20);
    const labels = new Set(lines.map(line=>/\bnode="([^"]+)"/.exec(line)?.[1]));
    assert.equal(labels.size,1);
    assert.ok([...labels][0],'all samples must include their cluster node ID');
    scraped.push([...labels][0]);
  }
  assert.deepEqual(scraped.sort(),ids);
});

test('two active replicas share sessions, search and cache invalidations and emit each authorized Socket.IO event once', async t => {
  const f = await issueFixture(t);
  const other = await createApp();
  let closed = false;
  t.after(async () => { if (!closed) await other.close(); });
  await other.listen(0,'127.0.0.1');
  const otherOrigin = await other.getUrl();
  const request = (origin:string, route:string, cookie=f.viewer.cookie, body?:unknown) => fetch(origin+'/api'+route,{
    method:body===undefined?'GET':'POST', body:JSON.stringify(body),
    headers:{cookie,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'},
  });
  const socket = async (origin:string, cookie:string) => {
    const client = io(origin,{
      transports:['websocket'],autoConnect:false,reconnection:false,timeout:2000,
      extraHeaders:{cookie,origin:'http://taskcup.test'},
    });
    t.after(()=>{client.disconnect();});
    await new Promise<void>((resolve,reject) => {
      client.once('connect',resolve).once('connect_error',reject).connect();
    });
    return client;
  };
  const home = new URL(f.base).origin;
  const [first,second,outsider] = await Promise.all([
    socket(home,f.viewer.cookie),socket(otherOrigin,f.viewer.cookie),socket(otherOrigin,f.outsider.cookie),
  ]);
  for (const member of [first,second])
    assert.deepEqual(await member.timeout(2000).emitWithAck('project.subscribe',{projectId:f.main.id}),{ok:true});
  assert.equal((await outsider.timeout(2000).emitWithAck('project.subscribe',{projectId:f.main.id})).error.code,'NOT_FOUND');
  const feeds = [first,second,outsider].map(client=>{
    const events:DeliveredEvent[] = [];
    client.on('project.event',(event:DeliveredEvent)=>{ if (event.type==='issue.created') events.push(event); });
    return events;
  });
  await response(await request(otherOrigin,'/query/search'),200);
  const field = await response<CustomFieldDefinition>(await f.request(f.admin,'/projects/'+f.main.id+'/custom-fields','POST',{
    name:'Расписание выдачи', kind:'text',
  }),201);
  const issue = await response<Issue>(await request(otherOrigin,f.list,f.member.cookie,{
    title:'Сканеры для терминала',extensions:{customFields:{[field.id]:'Северная смена'}},
  }),201);
  const query = '/query/search?'+new URLSearchParams({q:`cf[${field.id}] = "Северная смена" AND text ~ "сканер"`});
  await until(async()=>{
    const results = await request(otherOrigin,query);
    if (!results.ok) { await results.body?.cancel(); return undefined; }
    return (await results.json() as Page<Issue>).items.find(row=>row.id===issue.id);
  },'a field added on one node becomes searchable on the other');
  await until(()=>feeds[0]!.length && feeds[1]!.length || undefined,'both subscribers receive the other node’s write');
  await delay(250);
  assert.deepEqual(feeds.map(events=>events.length),[1,1,0]);
  assert.deepEqual(feeds[0],feeds[1]);
  assert.ok(feeds[0]!.some(event=>'issueId' in event.payload && event.payload.issueId===issue.id));
  await other.close();
  closed = true;
  assert.equal((await response<Issue>(await f.request(f.viewer,'/issues/'+issue.key),200)).id,issue.id);
});
