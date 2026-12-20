import assert from 'node:assert/strict';
import {mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {Pool} from 'pg';
import {Database} from '../src/core/database';
import {DemoCleanup} from '../src/modules/demo';
import {test, type TestContext} from 'node:test';
import {RequestMethod} from '@nestjs/common';
import {io} from 'socket.io-client';
import {createHash, randomUUID} from 'node:crypto';
import type {DeliveredEvent} from '@taskcup/shared';
import {demoRoute} from '../src/core/demo-routes';
import {ApiError} from '../src/core/errors';
import {OutboundClient} from '../src/core/outbound';
import {resolveOutboundSocket} from '../src/core/outbound-socket';
import {routeDefinitions} from '../src/core/route-patterns';
import {until} from './fixtures/webhooks';
import {createUnconfiguredTestServer} from './harness';

const origin = 'http://taskcup.test';
const sameOrigin = {'origin': origin, 'x-taskcup-request': '1', 'content-type': 'application/json'};

function enable(t: TestContext, options: Record<string,string> = {}) {
  for (const [key, value] of Object.entries({TASKCUP_DEMO:'1', ...options})) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

function enter(base: string, language = 'en', headers: Record<string,string> = sameOrigin) {
  return fetch(base + '/demo', {method:'POST', headers, body:JSON.stringify({language})});
}

async function visitor(base: string, language = 'en', headers: Record<string,string> = sameOrigin) {
  const response = await enter(base, language, headers);
  assert.equal(response.status, 200, await response.clone().text());
  const setCookie = response.headers.get('set-cookie')!;
  assert.match(setCookie, /HttpOnly; (?:Secure; )?SameSite=Strict/i);
  assert.doesNotMatch(setCookie, /;\s*Domain=/i);
  const cookie = setCookie.split(';')[0]!;
  const {path} = await response.json() as {path:string};
  assert.match(path, /^\/boards\/[0-9a-f-]{36}$/);
  return {cookie, board:path};
}

test('demo endpoints are absent in a normal installation', async t => {
  const {base, close} = await createUnconfiguredTestServer();
  t.after(close);
  for (const endpoint of ['/demo', '/demo/session'])
    assert.equal((await fetch(base + endpoint)).status, 404);
  assert.equal((await enter(base)).status, 404);
});

test('demo GET negotiates language without creating a visit and POST requires a same-origin browser', async t => {
  enable(t);
  const {base, db, close} = await createUnconfiguredTestServer();
  t.after(close);
  const localized = await fetch(base + '/demo?lang=de', {headers:{'accept-language':'ja'}});
  assert.equal(localized.status, 200);
  assert.deepEqual(await localized.json(), {language:'de'});
  assert.match(localized.headers.get('x-robots-tag') ?? '', /noindex/);
  const negotiate = (language: string) => fetch(base + '/demo', {headers:{'accept-language':language}}).then(r => r.json());
  assert.deepEqual(await negotiate('fa-AF, en;q=0.5'), {language:'fa'});
  assert.deepEqual(await negotiate('ko, sv;q=0.2'), {language:'en'});
  assert.equal((await enter(base, 'en', {...sameOrigin, origin:'https://foreign.example.test'})).status, 403);
  assert.equal((await enter(base, 'en', {origin})).status, 403);
  assert.equal((await db.pool.query('SELECT FROM users WHERE NOT anonymous_author')).rowCount, 0);
});

test('demo startup refuses an ordinary account', async t => {
  const {db, stopApp, close} = await createUnconfiguredTestServer();
  t.after(close);
  await db.pool.query("INSERT INTO users(email,name) VALUES('ordinary@example.test','A regular account')");
  await stopApp();
  enable(t);
  const {createApp} = await import('../src/bootstrap');
  await assert.rejects(async () => {
    const app = await createApp();
    try { await app.init(); }
    finally { await app.close(); }
  }, /demo.*ordinary|ordinary.*demo/i);
});

test('demo rejects session fixation and caps visits independently of client headers', async t => {
  enable(t, {TASKCUP_DEMO_CAPACITY:'2'});
  const {base, close} = await createUnconfiguredTestServer();
  t.after(close);
  const first = await visitor(base, 'ru');
  const second = await visitor(base, 'fa', {...sameOrigin, cookie:first.cookie});
  assert.notEqual(first.cookie, second.cookie);
  assert.equal((await fetch(base+'/demo/session',{headers:{cookie:first.cookie+'; '+second.cookie}})).status,401);
  const full = await enter(base, 'ja', {...sameOrigin, 'x-forwarded-for':'203.0.113.8'});
  assert.equal(full.status, 503);
  assert.ok(full.headers.has('retry-after'));
});

test('demo admits an office behind one address and supports 600 visits by default', async t => {
  enable(t);
  const {base, db, close} = await createUnconfiguredTestServer();
  t.after(close);
  const office = [];
  for (let index = 0; index < 30; index++) office.push(await visitor(base));
  const profiles = await Promise.all(office.map(({cookie}) => fetch(base+'/profile',{headers:{cookie}})));
  assert.deepEqual(profiles.map(profile => profile.status),Array(30).fill(200));
  for (const profile of profiles) await profile.body?.cancel();
  assert.equal((await db.pool.query('SELECT FROM demo_visits')).rowCount,30);
  const {demoSettings} = await import('../src/core/demo-mode');
  assert.equal(demoSettings().capacity,600);
  assert.equal(demoSettings().idleSeconds,1800);
  try {
    process.env.TASKCUP_DEMO_CAPACITY = '4000';
    assert.equal(demoSettings().capacity,4000);
  } finally {
    delete process.env.TASKCUP_DEMO_CAPACITY;
  }
});

test('demo reclaims the oldest idle slot and cleans expired visits in batches', async t => {
  enable(t,{TASKCUP_DEMO_CAPACITY:'4'});
  const {app, base, db, close} = await createUnconfiguredTestServer();
  t.after(close);
  const cleanup = app.get(DemoCleanup);
  await cleanup.onModuleDestroy();
  const visits = [await visitor(base,'en'),await visitor(base,'ru'),await visitor(base,'fa'),await visitor(base,'ja')];
  const check = (index: number) => fetch(base+'/demo/session',{headers:{cookie:visits[index]!.cookie}});
  assert.equal((await enter(base)).status,503);
  // Offsets keep all visits live while distinguishing the oldest from recently active visitors.
  await db.pool.query(`
    UPDATE demo_visits v SET idle_expires_at=statement_timestamp()+
      CASE u.language_preference WHEN 'en' THEN interval '16 min' WHEN 'ru' THEN interval '20 min'
      ELSE interval '27 min' END
    FROM users u WHERE u.id=v.user_id`);
  await db.pool.query("UPDATE demo_visits SET last_active_at=idle_expires_at-interval '30 min'");
  await visitor(base,'de');
  assert.equal((await check(0)).status,401);
  for (const index of [1,2,3]) assert.equal((await check(index)).status,200);
  await db.pool.query("UPDATE demo_visits v SET idle_expires_at=statement_timestamp() FROM users u WHERE v.user_id=u.id AND u.language_preference IN ('ru','fa')");
  assert.equal(await cleanup.purge(),3);
  assert.equal((await db.pool.query("SELECT FROM users WHERE language_preference IN ('ru','fa')")).rowCount,0);
});

test('demo returns busy within two seconds of waiting for admission and creates no late visit', async t => {
  enable(t);
  const {base, db, close} = await createUnconfiguredTestServer();
  t.after(close);
  const gate = await db.pool.connect();
  const makeRequest = () => fetch(base+'/demo',{method:'POST',headers:sameOrigin,
    body:JSON.stringify({language:'en'}),signal:AbortSignal.timeout(2200)});
  async function checkBusy() {
    const start = performance.now();
    const results = await Promise.all([makeRequest(),makeRequest()]);
    assert.deepEqual(results.map(result => result.status),[503,503]);
    assert.ok(performance.now()-start < 2100);
  }
  try {
    await gate.query("SELECT pg_advisory_lock(hashtext('taskcup.demo.admission'))");
    await checkBusy();
    await gate.query("SELECT pg_advisory_unlock(hashtext('taskcup.demo.admission'))");
    await gate.query('BEGIN');
    await gate.query('LOCK TABLE projects IN ACCESS EXCLUSIVE MODE');
    await checkBusy();
  } finally {
    await gate.query('ROLLBACK');
    await gate.query('SELECT pg_advisory_unlock_all()');
    gate.release();
  }
  await visitor(base);
  assert.equal((await db.pool.query('SELECT FROM demo_visits')).rowCount,1);
});

test('demo mutation inventory is reviewed and every other registered mutation is denied', async t => {
  enable(t);
  const {app, base, close} = await createUnconfiguredTestServer();
  t.after(close);
  const {cookie} = await visitor(base);
  const definitions = [...routeDefinitions(app)]
    .filter(({method}) => ![RequestMethod.GET, RequestMethod.HEAD, RequestMethod.OPTIONS].includes(method))
    .map(({method,parts,root,controller,handler}) => ({
      method:RequestMethod[method]!, path:(root ? '/' : '/api/') + parts.join('/'), handler:controller.name+'.'+handler.name,
    }));
  const declared = definitions.map(({method,path,handler}) => `${method} ${path} ${handler}`).sort().join('\n');
  const denied = definitions.filter(({method,path}) => !demoRoute(method,path) && !(method === 'POST' && path === '/api/auth/logout'));
  const server = new URL(base).origin;
  // Unique valid identifiers distinguish parameter routes from static aliases.
  const parameters = /:[A-Za-z][A-Za-z0-9_]*/g;
  for (const {method,path} of denied) {
    // Nest's ALL handlers (if any) must also reject the representative mutation.
    const verb = method === 'ALL' ? 'POST' : method;
    const url = path.replace(parameters, '76323901-7c32-4e15-8be8-2cd1fb1f8fe3').replace(/[{}*?]/g,'');
    const response = await fetch(server+url, {method:verb,headers:{...sameOrigin,cookie}});
    assert.ok(response.status === 403 || response.status === 404, `${verb} ${path} returned ${response.status}`);
    await response.body?.cancel();
  }
  assert.equal(createHash('sha256').update(declared).digest('hex'), '6710d6bb236a6cb427357f15335d64343367a8a8fe14389f13a05f6a8cc0778c');
});

type Visit = {user_id:string; project_id:string; key:string};
type DemoIssue = {id:string; key:string};

async function checked(response: Response, status = 200) {
  assert.equal(response.status,status,await response.clone().text());
  return response.json();
}

test('demo isolates projects, directories, searches, mentions, history, files and realtime', async t => {
  enable(t);
  const {base, db, close} = await createUnconfiguredTestServer();
  t.after(close);
  const a = await visitor(base,'en');
  const b = await visitor(base,'ja');
  const request = (who: typeof a, path: string, method = 'GET', body?: object) =>
    fetch(base+path,{method,headers:{...sameOrigin,cookie:who.cookie},body:body && JSON.stringify(body)});
  const {rows:[visitA,visitB]} = await db.pool.query<Visit>(`
    SELECT d.user_id,d.project_id,p.key FROM demo_visits d JOIN projects p ON p.id=d.project_id
    JOIN users u ON u.id=d.user_id ORDER BY u.language_preference`);
  assert.ok(visitA && visitB);
  const {rows:[issue]} = await db.pool.query<DemoIssue>(
    "SELECT id,$2::text||'-'||number AS key FROM issues WHERE project_id=$1 ORDER BY number LIMIT 1",[visitA.project_id,visitA.key]);
  assert.ok(issue);
  const own = '/issues/'+issue.key;
  const project = '/projects/'+visitA.project_id;
  const otherProject = '/projects/'+visitB.project_id;
  const result = await checked(await request(a,'/projects'));
  assert.deepEqual(result.items.map((row: {id:string}) => row.id),[visitA.project_id]);
  const board = await checked(await request(a,a.board));
  const inlineIssue = {title:'Check weak Wi-Fi before retrying payment',version:board.version};
  assert.equal((await request(b,a.board+'/issues','POST',inlineIssue)).status,404);
  const created = await checked(await request(a,a.board+'/issues','POST',inlineIssue),201);
  assert.ok(JSON.stringify(created).includes(visitA.key));
  assert.equal((await request(a,b.board)).status,404);
  assert.equal((await request(b,project)).status,404);
  assert.equal((await request(b,own)).status,404);
  assert.equal((await request(b,own+'/history')).status,404);
  await checked(await request(a,own+'/history'));
  assert.equal((await request(a,otherProject+'/members')).status,404);
  assert.equal((await request(a,project+'/people/'+visitB.user_id)).status,404);
  assert.equal((await request(a,'/users')).status,403);
  const members = await checked(await request(a,project+'/members'));
  assert.equal(members.items.length,4);
  const mentions = await checked(await request(a,own+'/mentions'));
  assert.equal(mentions.items.length,4);
  const foreignMention = await checked(await request(a,own+'/mentions/resolve','POST',{ids:[visitB.user_id]}));
  assert.deepEqual(foreignMention.items,[]);
  const boardFilter = await request(a,a.board+'/overview?assigneeId='+visitB.user_id);
  assert.equal(boardFilter.status,404);
  const search = await checked(await request(b,'/query/global?text='+issue.key));
  assert.ok(!JSON.stringify(search).includes(issue.id));
  const localSearch = await checked(await request(a,'/query/global?text='+issue.key));
  assert.ok(JSON.stringify(localSearch).includes(issue.id));
  assert.equal((await request(b,own+'/attachments/'+randomUUID())).status,403);
  assert.equal((await request(a,own+'/attachments','POST',{name:'sample.txt'})).status,403);
  await verifyEvents(t,base,a.cookie,b.cookie,visitA.project_id,visitB.project_id,async () => {
    const comment = await checked(await request(a,own+'/comments','POST',{body:'Parasol test note from this visit only'}),201);
    assert.equal((await request(b,own+'/comments/'+comment.id)).status,404);
    return comment.id as string;
  });
});

async function verifyEvents(t: TestContext, base: string, first: string, second: string,
  projectId: string, otherId: string, post: () => Promise<string>) {
  async function connect(cookie: string, project: string) {
    const socket = io(new URL(base).origin,{transports:['websocket'],reconnection:false,autoConnect:false,
      timeout:3000, extraHeaders:{origin,cookie}});
    t.after(() => {socket.disconnect();});
    await new Promise<void>((resolve,reject) => {
      socket.once('connect',resolve).once('connect_error',reject).connect();
    });
    const events: DeliveredEvent[] = [];
    socket.on('project.event',(event: DeliveredEvent) => events.push(event));
    assert.deepEqual(await socket.timeout(3000).emitWithAck('project.subscribe',{projectId:project}),{ok:true});
    return {socket,events};
  }
  const a = await connect(first,projectId);
  const b = await connect(second,otherId);
  const denied = await b.socket.timeout(3000).emitWithAck('project.subscribe',{projectId});
  assert.equal(denied.error?.code,'NOT_FOUND');
  const id = await post();
  const contains = (events: DeliveredEvent[]) => events.find(event => 'commentId' in event.payload && event.payload.commentId === id);
  await until(() => contains(a.events),'own project receives a comment event');
  assert.equal(contains(b.events),undefined);
}

test('demo creation rejects spoofed addresses and applies both admission windows', async t => {
  enable(t,{TASKCUP_DEMO_PER_ADDRESS:'1',TASKCUP_DEMO_STARTS_PER_MINUTE:'2'});
  const {base, close} = await createUnconfiguredTestServer();
  t.after(close);
  await visitor(base);
  const forwarded = (addr: string) => ({...sameOrigin,'x-forwarded-for':addr});
  assert.equal((await enter(base,'en',forwarded('198.51.100.2'))).status,429);
  process.env.TRUSTED_PROXY_HOST = '127.0.0.1';
  t.after(() => { delete process.env.TRUSTED_PROXY_HOST; });
  await visitor(base,'en',forwarded('198.51.100.2'));
  assert.equal((await enter(base,'en',forwarded('198.51.100.3'))).status,429);
});

test('demo denies outbound destinations before DNS resolution', async t => {
  enable(t,{OUTBOUND_ALLOWLIST:'127.0.0.1'});
  const {db,close} = await createUnconfiguredTestServer();
  t.after(close);
  let lookups = 0;
  const http = new OutboundClient(async () => {
    lookups++;
    return [{address:'192.0.2.1',family:4}];
  });
  const forbidden = (error: unknown) => error instanceof ApiError && error.getStatus() === 403;
  await assert.rejects(http.check('https://disabled.example.test'), forbidden);
  assert.equal(lookups,0);
  await assert.rejects(resolveOutboundSocket(db.pool,'127.0.0.1',2525), forbidden);
});

test('a demo visitor deletes a comment the way the browser asks and still cannot send a form', async t => {
  enable(t);
  const {base, db, close} = await createUnconfiguredTestServer();
  t.after(close);
  const {cookie} = await visitor(base);
  const {rows:[visit]} = await db.pool.query<{key:string}>(
    'SELECT p.key FROM demo_visits d JOIN projects p ON p.id=d.project_id');
  const url = base+'/issues/'+visit!.key+'-1/comments';
  const headers = {...sameOrigin,cookie};
  const created = await fetch(url,{method:'POST',headers,body:JSON.stringify({body:'Delivery moved to Friday'})});
  assert.equal(created.status,201);
  const {id} = await created.json() as {id:string};
  const form = await fetch(url+'/'+id,{method:'DELETE',body:'confirm=1',
    headers:{...headers,'content-type':'application/x-www-form-urlencoded'}});
  assert.equal(form.status,415);
  // The web client declares JSON on every change, including a DELETE that carries no body.
  const deleted = await fetch(url+'/'+id,{method:'DELETE',headers});
  assert.ok(deleted.ok,deleted.status+' '+await deleted.text());
  assert.equal((await db.pool.query('SELECT FROM issue_comments WHERE body=$1',['Delivery moved to Friday'])).rowCount,0);
});

test('demo charges concurrent writes atomically and refuses oversized and compressed requests', async t => {
  enable(t,{TASKCUP_DEMO_WRITES:'2'});
  const {base, db, close} = await createUnconfiguredTestServer();
  t.after(close);
  const {cookie} = await visitor(base);
  const {rows:[visit]} = await db.pool.query<{project_id:string;key:string}>(`
    SELECT d.project_id,p.key FROM demo_visits d JOIN projects p ON p.id=d.project_id`);
  const url = base+'/issues/'+visit!.key+'-1/comments';
  const save = (body: string, extra?: Record<string,string>) =>
    fetch(url,{method:'POST',headers:{...sameOrigin,...extra,cookie},body:JSON.stringify({body})});
  assert.equal((await save('x'.repeat(25000))).status,413);
  assert.equal((await save('short comment',{'content-encoding':'gzip'})).status,415);
  const results = await Promise.all(['One','Two','Three','Four'].map(n => save(n+' note')));
  assert.deepEqual(results.map(r => r.status).sort(),[201,201,429,429]);
  assert.equal((await db.pool.query('SELECT FROM issue_comments WHERE body IN ($1,$2,$3,$4)',
    ['One note','Two note','Three note','Four note'])).rowCount,2);
});

test('demo cleanup rolls back an interrupted batch and purges expired visits and attachment bytes after restart', async t => {
  const storage = await mkdtemp(join(tmpdir(),'taskcup-demo-'));
  enable(t,{ATTACHMENTS_DIR:storage,TASKCUP_DEMO_IDLE_SECONDS:'120',TASKCUP_DEMO_LIFETIME_SECONDS:'3600'});
  t.after(() => rm(storage,{recursive:true,force:true}));
  const {app,base,db,stopApp,close} = await createUnconfiguredTestServer();
  let restarted: typeof app | undefined;
  t.after(async () => {
    try { await restarted?.close(); }
    finally { await close(); }
  });
  const expired = await visitor(base,'de');
  await visitor(base,'ru');
  const {rows:[visit]} = await db.pool.query<Visit>(`
    SELECT d.user_id,d.project_id,p.key FROM demo_visits d JOIN projects p ON p.id=d.project_id
    JOIN users u ON u.id=d.user_id WHERE u.language_preference='de'`);
  assert.ok(visit);
  const {rows: roster} = await db.pool.query<{user_id:string}>('SELECT user_id FROM demo_people WHERE visit_id=$1',[visit.user_id]);
  const people = roster.map(row => row.user_id);
  const upload = randomUUID();
  await db.pool.query(`
    INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview)
    SELECT $2,id,$3,'fixture.txt','text/plain',7,false FROM issues WHERE project_id=$1 AND number=1`,
  [visit.project_id,upload,visit.user_id]);
  await writeFile(join(storage,upload),'fixture');
  await db.pool.query(`
    INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at)
    VALUES($1,$2,'cleanup fixture',ARRAY['read'],statement_timestamp()+interval '1 hour')`,
  [visit.user_id,randomUUID()]);
  await db.pool.query(`
    CREATE FUNCTION demo_test_interruption() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture interrupts cleanup'; END; $$;
    CREATE TRIGGER demo_test_interruption BEFORE DELETE ON projects
      FOR EACH ROW EXECUTE FUNCTION demo_test_interruption()`);
  // Active foreground reads renew an idle deadline and background polling leaves it alone.
  await db.pool.query("UPDATE demo_visits SET idle_expires_at=statement_timestamp()+interval '30 seconds' WHERE user_id=$1",[visit.user_id]);
  const deadline = () => db.pool.query<{remaining:number}>(`
    SELECT extract(epoch FROM idle_expires_at-statement_timestamp())::int AS remaining FROM demo_visits WHERE user_id=$1`,
  [visit.user_id]).then(result => result.rows[0]!.remaining);
  const headers = {cookie:expired.cookie};
  await checked(await fetch(base+'/profile',{headers:{...headers,'x-taskcup-background':'1'}}));
  assert.ok(await deadline() < 35);
  await checked(await fetch(base+'/profile',{headers}));
  assert.ok(await deadline() > 100);
  await db.pool.query(`UPDATE demo_visits SET expires_at=statement_timestamp()+interval '25 seconds',
    idle_expires_at=statement_timestamp()+interval '10 seconds' WHERE user_id=$1`,[visit.user_id]);
  await checked(await fetch(base+'/profile',{headers}));
  assert.ok(await deadline() > 20 && await deadline() <= 25);
  await db.pool.query("UPDATE demo_visits SET expires_at=statement_timestamp()-interval '1 second',idle_expires_at=statement_timestamp()-interval '1 second' WHERE user_id=$1",[visit.user_id]);
  assert.equal((await fetch(base+'/demo/session',{headers})).status,401);
  await assert.rejects(app.get(DemoCleanup).purge(), /fixture interrupts cleanup/);
  assert.deepEqual(await readdir(storage),[upload]);
  assert.equal((await db.pool.query('SELECT FROM demo_people WHERE visit_id=$1',[visit.user_id])).rowCount,4);
  await db.pool.query('DROP TRIGGER demo_test_interruption ON projects; DROP FUNCTION demo_test_interruption()');
  await stopApp();
  const {createApp} = await import('../src/bootstrap');
  restarted = await createApp();
  await restarted.listen(0,'127.0.0.1');
  const pool = restarted.get(Database).pool;
  await until(async () => (await readdir(storage)).length === 0 || undefined, 'durable attachment cleanup');
  assert.equal((await pool.query('SELECT FROM demo_visits')).rowCount,1);
  assert.equal((await pool.query('SELECT FROM users WHERE id=ANY($1::uuid[])',[people])).rowCount,0);
  assert.equal((await pool.query('SELECT FROM projects WHERE id=$1',[visit.project_id])).rowCount,0);
  assert.equal((await pool.query('SELECT FROM board_sprints WHERE project_id=$1',[visit.project_id])).rowCount,0);
  assert.equal((await pool.query('SELECT FROM issue_ops_attachment_cleanup WHERE attachment_id=$1',[upload])).rowCount,0);
  await assertForeignKeysCleared(pool,people,visit.project_id);
  const {rows: retained} = await pool.query(`
    SELECT kind,subject,target FROM permission_scope_changes
    WHERE subject=ANY($1::uuid[]) OR target=ANY($1::uuid[])`, [[visit.project_id,...people]]);
  assert.deepEqual(retained,[]);
});

test('demo shrinks oversized indexes after the last visit is removed', async t => {
  enable(t);
  const {app,base,db,close} = await createUnconfiguredTestServer();
  t.after(close);
  await visitor(base);
  const indexBytes = async () => Number((await db.pool.query("SELECT pg_indexes_size('issue_history') AS bytes")).rows[0]!.bytes);
  const empty = await indexBytes();
  await db.pool.query(`
    INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
    SELECT i.id,i.author_id,'title','"Old title"'::jsonb,to_jsonb('Updated title '||n),now()
    FROM issues i CROSS JOIN generate_series(1,6000) n WHERE i.number=1`);
  const used = await indexBytes();
  assert.ok(used>empty+512*1024);
  await db.pool.query('UPDATE demo_visits SET idle_expires_at=statement_timestamp()');
  const cleanup = app.get(DemoCleanup);
  await cleanup.purge();
  await db.pool.query('VACUUM (ANALYZE) issue_history');
  cleanup.wake();
  await until(async () => await indexBytes() <= empty+128*1024 ? true : undefined,
    'empty demo should release the space used by work item history indexes');
  assert.equal((await db.pool.query('SELECT FROM issue_history')).rowCount,0);
  await visitor(base);
});

async function assertForeignKeysCleared(pool: Pool, people: string[], project: string) {
  const {rows} = await pool.query<{reference:string; sql:string}>(`
    SELECT c.confrelid::regclass::text AS reference,
      format('SELECT 1 FROM %I.%I WHERE %I=ANY($1::uuid[]) LIMIT 1', ns.nspname,t.relname,a.attname) AS sql
    FROM pg_constraint c
    JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace ns ON ns.oid=t.relnamespace
    JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=c.conkey[1]
    WHERE c.contype='f' AND c.confrelid IN ('users'::regclass,'projects'::regclass)
      AND cardinality(c.conkey)=1`);
  assert.ok(rows.length > 200);
  for (const {reference,sql} of rows)
    assert.equal((await pool.query(sql,[reference === 'users' ? people : [project]])).rowCount,0,sql);
}
