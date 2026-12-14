import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import type {AddressInfo} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import {test} from 'node:test';
import {importJobSchema,importProjectFields,type ImportJob,type SiteSettings} from '@taskcup/shared';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;

function latch() {
  let open!:()=>void;
  const ready = new Promise<void>(resolve => {open=resolve;});
  return {ready,open};
}

async function waitFor(f:Fixture,user:IssueTestUser,url:string,state:ImportJob['state']) {
  let last:ImportJob|undefined;
  for (const until = Date.now()+30_000; Date.now()<until;) {
    last = importJobSchema.parse(await response(await f.request(user,url),200));
    if (last.state === state) return last;
    assert.notEqual(last.state,'failed',JSON.stringify(last));
    await sleep(50);
  }
  assert.fail('Expected '+state+' but received '+JSON.stringify(last));
}

test('GitHub REST issues https://docs.github.com/en/rest/issues/issues#list-repository-issues are paged through a private connection', async t => {
  const f = await issueFixture(t);
  const base = `/projects/${f.main.id}/imports`;
  const token = 'fixture-access-'+randomUUID();
  const requests:string[] = [];
  let rateLimited = false;
  let pause: {entered:()=>void;released:Promise<void>} | undefined;
  const prior = process.env.OUTBOUND_ALLOWLIST;
  const environment = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (prior === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = prior;
    if (environment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = environment;
  });
  const server = createServer((req,res) => {
    const address = new URL(req.url!,`http://${req.headers.host}`);
    requests.push(address.pathname+' '+address.searchParams.get('page'));
    res.setHeader('content-type','application/json');
    if (req.headers.authorization !== 'Bearer '+token) {
      res.statusCode = 401;
      return res.end(JSON.stringify({message:'Bad credentials'}));
    }
    if (address.pathname === '/user/repos') {
      return res.end(JSON.stringify([{id:9999001,name:'example_fixture',full_name:'example_fixture/Inventory-Demo',private:false,archived:false}]));
    }
    if (address.pathname === '/repos/example_fixture/Inventory-Demo/issues') {
      if (pause) {
        pause.entered();
        return void pause.released.then(() => res.end(JSON.stringify([{id:94,number:1350,title:'Запрещённая запись',state:'open'}])));
      }
      if (!rateLimited) {
        rateLimited = true;
        res.statusCode = 429;
        res.setHeader('retry-after','0');
        return res.end(JSON.stringify({message:'Rate limited'}));
      }
      if (address.searchParams.get('page') !== '2') {
        const next = new URL(address.pathname,'https://never-contact.example.test');
        next.searchParams.set('page','2');
        res.setHeader('link',`<${next.href}>; rel="next"`);
        return res.end(JSON.stringify([{id:1,node_id:'MDU6SXNzdWUx',number:1347,title:'Маршрут: перенести приёмку',body:'Изображение в инструкции',
          state:'open',locked:false,user:{login:'example_fixture',id:1},assignee:null,milestone:null,labels:[{id:999999991,name:'bug'}],comments:1},
        {id:3,number:1349,title:'Pull request',state:'open',pull_request:{url:'https://api.github.com/repos/example_fixture/Inventory-Demo/pulls/1349'}}]));
      }
      return res.end(JSON.stringify([{id:2,node_id:'MDU6SXNzdWUy',number:1348,title:'Заменить этикетку',body:null,state:'closed',locked:false,
        user:null,assignee:null,milestone:null,labels:[],comments:0}]));
    }
    if (address.pathname === '/repos/example_fixture/Inventory-Demo/issues/1347/comments') {
      return res.end(JSON.stringify([{id:1,body:'Согласовано с пунктом выдачи',created_at:'2011-04-14T16:00:49Z',user:null}]));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({message:'Unknown fixture route'}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => new Promise<void>((resolve,reject)=>server.close(error => error ? reject(error) : resolve())));
  const baseUrl = 'http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const input = {provider:'github',baseUrl,token};

  const viewer = await f.request(f.viewer,base+'/connections','POST',input);
  await rejected(viewer,403,'FORBIDDEN');
  await rejected(await f.request(f.member,base+'/connections','POST',{...input,baseUrl:baseUrl+'?token='+token}),400,'INVALID_INPUT');
  const connection = await response<{id:string;provider:string}>(await f.request(f.member,base+'/connections','POST',input),201);
  assert.deepEqual(connection,{id:connection.id,provider:'github'});
  const stored = await f.db.pool.query<{ciphertext:Buffer}>('SELECT ciphertext FROM integration_secrets WHERE reference=$1',[connection.id]);
  assert.equal(stored.rowCount,1);
  assert.ok(!stored.rows[0]?.ciphertext.includes(Buffer.from(token)));

  const sourceUrl = base+'/connections/'+connection.id+'/sources';
  await rejected(await f.request(f.member,base+'/connections/garbage/sources'),400,'INVALID_INPUT');
  const known = await response(await f.request(f.admin,sourceUrl),404);
  const missing = await response(await f.request(f.admin,base+'/connections/'+randomUUID()+'/sources'),404);
  assert.deepEqual(known,missing);
  assert.deepEqual(await response(await f.request(f.member,sourceUrl),200),
    {items:[{id:'example_fixture/Inventory-Demo',name:'example_fixture/Inventory-Demo',selectable:true}],nextCursor:null});
  await rejected(await f.request(f.member,sourceUrl+'?cursor=malformed'),400,'INVALID_INPUT');
  const audit = await f.db.pool.query<{object_name:string}>('SELECT object_name FROM audit_entries WHERE object_id=$1',[connection.id]);
  assert.ok(audit.rows.some(row => row.object_name==='github'));
  assert.ok(!JSON.stringify(audit.rows).includes(token));

  const count = requests.length;
  await rejected(await f.request(f.member,base+'/jobs/remote','POST',{
    connectionId:connection.id,sourceId:'../../admin',options:{format:'json',mode:'preview'},
  }),400,'INVALID_INPUT');
  assert.equal(requests.length,count);
  const {rows:[workflow]} = await f.db.pool.query<{name:string}>('SELECT name FROM issue_statuses WHERE project_id=$1 AND is_default',[f.main.id]);
  const payload = {connectionId:connection.id,sourceId:'example_fixture/Inventory-Demo',options:{format:'json',mode:'preview',mapping:{
    version:1,delimiter:',',columns:[{index:0,header:'title',field:'title'},
      {index:importProjectFields.indexOf('status'),header:'status',field:'status',
        values:[{from:'open',to:workflow!.name},{from:'closed',to:workflow!.name}]},
      {index:importProjectFields.indexOf('comments'),header:'comments',field:'comments'}],
  }}};
  const job = importJobSchema.parse(await response(await f.request(f.member,base+'/jobs/remote','POST',payload),202));
  const url = base+'/jobs/'+job.id;
  const ready = await waitFor(f,f.member,url,'ready');
  assert.equal(ready.report?.total,2);
  assert.equal(ready.report?.valid,2);
  assert.ok(rateLimited);
  assert.ok(requests.includes('/repos/example_fixture/Inventory-Demo/issues 2'));
  assert.ok(requests.some(route => route.startsWith('/repos/example_fixture/Inventory-Demo/issues/1347/comments ')));
  assert.ok(!JSON.stringify(ready).includes(token));
  await response(await f.request(f.member,url+'/run','POST'),202);
  assert.equal((await waitFor(f,f.member,url,'completed')).created,2);
  const {rows:issues} = await f.db.pool.query<{title:string}>('SELECT title FROM issues WHERE project_id=$1 ORDER BY number',[f.main.id]);
  assert.deepEqual(issues.map(issue => issue.title),['Маршрут: перенести приёмку','Заменить этикетку']);
  await response(await f.request(f.member,base+'/connections/'+connection.id,'DELETE'),204);
  assert.equal((await f.db.pool.query('SELECT 1 FROM integration_secrets WHERE reference=$1',[connection.id])).rowCount,0);

  // Import the same repository through a second connection. The source identity outlives the credentials.
  const next = await response<{id:string}>(await f.request(f.member,base+'/connections','POST',input),201);
  const replay = importJobSchema.parse(await response(await f.request(f.member,base+'/jobs/remote','POST',{
    ...payload,connectionId:next.id,
  }),202));
  const repeated = await waitFor(f,f.member,base+'/jobs/'+replay.id,'ready');
  assert.deepEqual(repeated.sourceWarnings,[{row:1,issueKey:'SHIP-1'},{row:2,issueKey:'SHIP-2'}]);

  const taskcupToken = await response<{id:string;secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Доступ к импорту',scopes:['write'],
  }),201);
  const bearer = (path:string,body:unknown) => fetch(f.base+path,{method:'POST',
    headers:{authorization:'Bearer '+taskcupToken.secret,'content-type':'application/json'},body:JSON.stringify(body),
  });
  const fromToken = await response<{id:string}>(await bearer(base+'/connections',input),201);
  const entered = latch();
  const release = latch();
  pause = {entered:entered.open,released:release.ready};
  const head = requests.length;
  const pending = importJobSchema.parse(await response(await bearer(base+'/jobs/remote',{...payload,connectionId:fromToken.id}),202));
  try {
    await Promise.race([entered.ready,sleep(5000,undefined,{ref:false}).then(() => assert.fail('No provider request while job was queued'))]);
    await response(await f.request(f.member,'/profile/tokens/'+taskcupToken.id,'DELETE'),204);
  } finally { release.open(); }
  const denied = await waitFor(f,f.member,base+'/jobs/'+pending.id,'failed');
  assert.equal(denied.errorCode,'UNAUTHENTICATED');
  assert.equal(denied.report,null);
  assert.equal(requests.length-head,1);

  pause = undefined;
  await rejected(await f.request(f.member,'/imports/connections','POST',input),403,'FORBIDDEN');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const policy = await response<SiteSettings>(await f.request(f.admin,'/admin/settings'),200);
  await response(await f.request(f.admin,'/admin/settings','PATCH',{
    version:policy.version,advanced:{...policy.advanced,projectKeyPattern:'[A-Z][A-Z0-9_]+'},
  }),200);
  const systemConnection = await response<{id:string}>(await f.request(f.admin,'/imports/connections','POST',input),201);
  const system = {...payload,connectionId:systemConnection.id,options:{format:'json',mode:'preview',mapping:{
    version:1,delimiter:',',columns:[{index:0,header:'title',field:'title'}],
  }}};
  await rejected(await f.request(f.admin,'/imports/jobs/remote','POST',system),400,'INVALID_INPUT');
  const systemJob = importJobSchema.parse(await response(await f.request(f.admin,'/imports/jobs/remote','POST',{
    ...system,destination:{key:'remote_ops',name:'Обработка курьерских посылок'},
  }),202));
  const systemUrl = '/imports/jobs/'+systemJob.id;
  assert.equal((await waitFor(f,f.admin,systemUrl,'ready')).report?.valid,2);
  await response(await f.request(f.admin,systemUrl+'/run','POST'),202);
  assert.equal((await waitFor(f,f.admin,systemUrl,'completed')).created,2);
  const {rows:[imported]} = await f.db.pool.query<{count:number}>(
    "SELECT count(*)::int AS count FROM issues i JOIN projects p ON p.id=i.project_id WHERE p.key='REMOTE_OPS'",
  );
  assert.equal(imported?.count,2);
});
