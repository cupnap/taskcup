import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {randomUUID} from 'node:crypto';
import type {AddressInfo} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import {test,type TestContext} from 'node:test';
import {importJobSchema,type ImportJob} from '@taskcup/shared';
import {issueFixture,rejected,response,type IssueTestUser} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type GithubIssue = {id:number;number:number;title:string;updated_at:string};
const repository = '/repos/example_fixture/Inventory-Demo/issues';

function allowLoopback(t:TestContext) {
  const prior = process.env.OUTBOUND_ALLOWLIST;
  const environment = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (prior === undefined) delete process.env.OUTBOUND_ALLOWLIST; else process.env.OUTBOUND_ALLOWLIST = prior;
    if (environment === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = environment;
  });
}

async function serve(t:TestContext,handler:(req:IncomingMessage,res:ServerResponse,url:URL)=>unknown) {
  const server = createServer((req,res) => {
    const url = new URL(req.url!,'http://127.0.0.1');
    res.setHeader('content-type','application/json');
    void Promise.resolve(handler(req,res,url)).catch(() => { if (!res.headersSent) { res.statusCode = 500; res.end('{}'); } });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return 'http://127.0.0.1:'+(server.address() as AddressInfo).port;
}

const stamp = (second:number) => new Date(Date.UTC(2025,0,1)+second*1000).toISOString().replace('.000Z','Z');
const issues = (count:number) => Array.from({length:count},(_,index):GithubIssue =>
  ({id:index+1,number:index+1,title:'Маршрут '+(index+1),updated_at:stamp(index+1)}));

// Lists issues as the GitHub REST API does for sort=updated, direction=asc and since.
function github(token:string,state:{issues:GithubIssue[]},hooks:{
  before?:(key:string)=>{status:number}|undefined; after?:(key:string)=>void; delayMs?:number;
} = {}) {
  const served = new Map<string,number>();
  const handler = async (req:IncomingMessage,res:ServerResponse,url:URL) => {
    if (req.headers.authorization !== 'Bearer '+token) { res.statusCode = 401; return res.end('{"message":"Bad credentials"}'); }
    if (url.pathname === '/user/repos') return res.end(JSON.stringify([{full_name:'example_fixture/Inventory-Demo'}]));
    if (url.pathname !== repository) { res.statusCode = 404; return res.end('{"message":"Not Found"}'); }
    if (hooks.delayMs) await sleep(hooks.delayMs);
    const page = Number(url.searchParams.get('page') ?? '1');
    const per = Number(url.searchParams.get('per_page') ?? '30');
    const since = url.searchParams.get('since') ?? '';
    const key = since+'|'+page;
    const failure = hooks.before?.(key);
    if (failure) { res.statusCode = failure.status; return res.end('{"message":"Unavailable"}'); }
    // Without sort and direction GitHub lists the newest issues first.
    const ascending = url.searchParams.get('sort') === 'updated' && url.searchParams.get('direction') === 'asc';
    const ordered = state.issues.filter(issue => issue.updated_at >= since).sort(ascending
      ? (left,right) => left.updated_at.localeCompare(right.updated_at) || left.id-right.id
      : (left,right) => right.id-left.id);
    const rows = ordered.slice((page-1)*per,page*per);
    if (page*per < ordered.length) res.setHeader('link',`<https://api.github.com${repository}?page=${page+1}>; rel="next"`);
    served.set(key,(served.get(key) ?? 0)+1);
    res.end(JSON.stringify(rows.map(issue => ({...issue,node_id:'I_'+issue.id,body:null,state:'open',user:{login:'example_fixture'},labels:[],comments:0}))));
    hooks.after?.(key);
  };
  return {served,handler};
}

async function remoteJob(f:Fixture,user:IssueTestUser,projectId:string,baseUrl:string,token:string) {
  const base = `/projects/${projectId}/imports`;
  const connection = await response<{id:string}>(await f.request(user,base+'/connections','POST',{provider:'github',baseUrl,token}),201);
  const job = importJobSchema.parse(await response(await f.request(user,base+'/jobs/remote','POST',{
    connectionId:connection.id,sourceId:'example_fixture/Inventory-Demo',options:{format:'json',mode:'preview'},
  }),202));
  return base+'/jobs/'+job.id;
}

async function settle(f:Fixture,user:IssueTestUser,url:string,ms:number) {
  let job:ImportJob|undefined;
  for (const until = Date.now()+ms; Date.now()<until;) {
    job = importJobSchema.parse(await response(await f.request(user,url),200));
    if (['ready','completed','failed','cancelled'].includes(job.state)) return job;
    await sleep(200);
  }
  assert.fail('The import job did not settle: '+JSON.stringify(job));
}

const titles = async (f:Fixture,url:string) => (await f.db.pool.query<{title:string}>(
  "SELECT value->'issue'->>'title' AS title FROM import_job_rows WHERE job_id=$1 AND value->>'kind'='issue'",[url.split('/').at(-1)],
)).rows.map(row => row.title).sort();

test('A provider outage of a minute during the download is waited out without downloading saved pages again', {timeout:900_000}, async t => {
  allowLoopback(t);
  const f = await issueFixture(t);
  const token = 'ghp_'+randomUUID().replaceAll('-','');
  let outageUntil = 0;
  let pages = 0;
  const source = github(token,{issues:issues(600)},{
    before:() => Date.now() < outageUntil ? {status:503} : undefined,
    after:() => { if (++pages === 4) outageUntil = Date.now()+60_000; },
  });
  const url = await remoteJob(f,f.member,f.main.id,await serve(t,source.handler),token);
  const ready = await settle(f,f.member,url,600_000);
  assert.equal(ready.state,'ready',ready.errorCode ?? undefined);
  assert.equal(ready.report?.valid,600);
  assert.deepEqual([...source.served.values()].filter(count => count > 1),[],'A saved page was downloaded again');
  assert.ok(source.served.size >= 12);
});

for (const [problem,sqlState] of [['outage','58030'],['transaction timeout','25P04']] as const) {
  test(`A provider download resumes saved pages after a database ${problem} lasting 45 seconds`, {timeout:900_000}, async t => {
    allowLoopback(t);
    const f = await issueFixture(t);
    await f.db.pool.query(`CREATE TABLE test_secret_outage(active boolean NOT NULL); INSERT INTO test_secret_outage VALUES(false);
      CREATE FUNCTION test_secret_outage() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF (SELECT active FROM test_secret_outage) THEN RAISE EXCEPTION 'storage unavailable' USING ERRCODE='${sqlState}'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER test_secret_outage BEFORE INSERT ON integration_secrets FOR EACH ROW EXECUTE FUNCTION test_secret_outage()`);
    const token = 'ghp_'+randomUUID().replaceAll('-','');
    let pages = 0;
    let outage:Promise<unknown>|undefined;
    const source = github(token,{issues:issues(600)},{after:() => {
      if (++pages !== 4) return;
      outage = f.db.pool.query('UPDATE test_secret_outage SET active=true')
        .then(() => sleep(45_000)).then(() => f.db.pool.query('UPDATE test_secret_outage SET active=false'));
    }});
    const url = await remoteJob(f,f.member,f.main.id,await serve(t,source.handler),token);
    const ready = await settle(f,f.member,url,600_000);
    await outage;
    assert.equal(ready.state,'ready',ready.errorCode ?? undefined);
    assert.equal(ready.report?.valid,600);
    const repeated = [...source.served].filter(([,count]) => count > 1);
    assert.ok(repeated.length <= 1,`Pages saved before the outage were downloaded again: ${JSON.stringify(repeated)}`);
  });
}

test('Issues created, changed or deleted while the provider download waits are imported once and none is lost', {timeout:600_000}, async t => {
  allowLoopback(t);
  const f = await issueFixture(t);
  for (const change of ['created','changed','deleted'] as const) {
    const token = 'ghp_'+randomUUID().replaceAll('-','');
    const state = {issues:issues(300)};
    let pages = 0;
    const source = github(token,state,{after:() => {
      if (++pages !== 3) return;
      if (change === 'created') state.issues.push({id:1000,number:1000,title:'Маршрут 1000',updated_at:stamp(5000)});
      if (change === 'changed') state.issues[4]!.updated_at = stamp(6000);
      if (change === 'deleted') state.issues.splice(9,1);
    }});
    const url = await remoteJob(f,f.member,f.main.id,await serve(t,source.handler),token);
    const ready = await settle(f,f.member,url,300_000);
    assert.equal(ready.state,'ready',ready.errorCode ?? undefined);
    const expected = issues(300).map(issue => issue.title);
    if (change === 'created') expected.push('Маршрут 1000');
    assert.deepEqual(await titles(f,url),expected.sort(),change);
    assert.equal(ready.report?.problemCount,0,change);
    await response(await f.request(f.member,url+'/cancel','POST'),200);
  }
});

test('Slow provider downloads in two projects leave validation places for a file import elsewhere', {timeout:600_000}, async t => {
  allowLoopback(t);
  const f = await issueFixture(t);
  const token = 'ghp_'+randomUUID().replaceAll('-','');
  const baseUrl = await serve(t,github(token,{issues:issues(1000)},{delayMs:1500}).handler);
  const slow:string[] = [];
  for (const key of ['SLOWA','SLOWB']) {
    const project = await f.project(key);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin') ON CONFLICT DO NOTHING",[project.id,f.member.id]);
    slow.push(await remoteJob(f,f.member,project.id,baseUrl,token));
  }
  for (const url of slow) for (const until = Date.now()+30_000;;) {
    const {rows:[job]} = await f.db.pool.query<{lease:string|null}>('SELECT lease FROM import_jobs WHERE id=$1',[url.split('/').at(-1)]);
    if (job?.lease) break;
    assert.ok(Date.now() < until,'The provider download did not start');
    await sleep(100);
  }
  const form = new FormData();
  form.set('file',new Blob(['Summary,Labels\nСверить накладную,склад\n']),'накладные.csv');
  form.set('config',JSON.stringify({format:'csv',mode:'preview'}));
  const started = Date.now();
  const quick = `/projects/${f.main.id}/imports/jobs/`+importJobSchema.parse(await response(await fetch(f.base+`/projects/${f.main.id}/imports/jobs`,{
    method:'POST',headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:form,
  }),202)).id;
  const ready = await settle(f,f.member,quick,60_000);
  assert.equal(ready.state,'ready');
  assert.ok(Date.now()-started < 15_000,`The file import waited ${Date.now()-started} ms for provider downloads`);
  for (const url of slow) {
    assert.equal(importJobSchema.parse(await response(await f.request(f.member,url),200)).state,'validating');
    await response(await f.request(f.member,url+'/cancel','POST'),200);
  }
});

test('Browsing provider sources reports redirects, unreachable addresses and provider failures as 4xx and follows a renamed repository on the same host', async t => {
  allowLoopback(t);
  const f = await issueFixture(t);
  const token = 'ghp_'+randomUUID().replaceAll('-','');
  const mode = {value:'moved' as 'moved'|'elsewhere'|'failing'};
  const elsewhere = await serve(t,(_req,res) => res.end('[]'));
  const baseUrl = await serve(t,(req,res,url) => {
    if (req.headers.authorization !== 'Bearer '+token) { res.statusCode = 401; return res.end('{}'); }
    if (url.pathname === '/repositories/9999001/repos') return res.end(JSON.stringify([{full_name:'example_fixture/Renamed'}]));
    if (mode.value === 'failing') { res.statusCode = 500; return res.end('{}'); }
    res.statusCode = 301;
    res.setHeader('location',mode.value === 'moved' ? '/repositories/9999001/repos'+url.search : elsewhere+url.pathname);
    res.end('{}');
  });
  const base = `/projects/${f.main.id}/imports/connections`;
  const browse = async (address:string) => {
    const connection = await response<{id:string}>(await f.request(f.member,base,'POST',{provider:'github',baseUrl:address,token}),201);
    return f.request(f.member,base+'/'+connection.id+'/sources');
  };
  const moved = await response<{items:{id:string}[]}>(await browse(baseUrl),200);
  assert.deepEqual(moved.items.map(item => item.id),['example_fixture/Renamed']);
  mode.value = 'elsewhere';
  await rejected(await browse(baseUrl),400,'IMPORT_PROVIDER_REDIRECT');
  mode.value = 'failing';
  await rejected(await browse(baseUrl),424,'IMPORT_PROVIDER_UNAVAILABLE');
  const closed = createServer();
  closed.listen(0,'127.0.0.1');
  await once(closed,'listening');
  const port = (closed.address() as AddressInfo).port;
  await new Promise<void>(resolve => closed.close(() => resolve()));
  await rejected(await browse('http://127.0.0.1:'+port),400,'IMPORT_PROVIDER_UNREACHABLE');
});

test('An import that failed because its project was archived keeps its status and report readable', {timeout:600_000}, async t => {
  const f = await issueFixture(t);
  const route = `/projects/${f.main.id}/imports/jobs`;
  const form = new FormData();
  form.set('file',new Blob([JSON.stringify({issues:Array.from({length:3000},(_,index) => ({
    sourceId:'arch-'+index,title:'Сверить накладную № '+(4875+index),labels:[index%2 ? 'склад' : 'доставка'],
  }))})]),'выгрузка.json');
  form.set('config',JSON.stringify({format:'json',mode:'import'}));
  const url = route+'/'+importJobSchema.parse(await response(await fetch(f.base+route,{method:'POST',
    headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:form}),202)).id;
  for (const until = Date.now()+120_000;;) {
    const job = importJobSchema.parse(await response(await f.request(f.member,url),200));
    if (job.state === 'importing' && job.processed > 0) break;
    assert.ok(Date.now() < until && !['completed','failed'].includes(job.state),JSON.stringify(job));
    await sleep(50);
  }
  await response(await f.request(f.admin,'/projects/'+f.main.id,'PATCH',{archived:true}),200);
  const failed = await settle(f,f.member,url,120_000);
  assert.deepEqual([failed.state,failed.errorCode],['failed','IMPORT_ACCESS_REVOKED']);
  const report = await f.request(f.member,url+'/report');
  assert.equal(report.status,200);
  assert.ok(Array.isArray((JSON.parse(await report.text()) as {problems:unknown}).problems));
  await rejected(await f.request(f.member,url+'/run','POST'),409,'PROJECT_ARCHIVED');
});
