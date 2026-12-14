import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer,type RequestListener} from 'node:http';
import {createServer as createTcpServer,type Socket} from 'node:net';
import test,{type TestContext} from 'node:test';
import type {AutomationRule,Issue} from '@taskcup/shared';
import {AutomationWorker} from '../src/modules/automation/worker';
import {issueFixture,rejected,response,type IssueTestUser} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';

type Fixture=Awaited<ReturnType<typeof issueFixture>>;
const rulesPath=(projectId:string)=>'/projects/'+projectId+'/automation/rules';
const requestRule=(url:string)=>({name:'Подтвердить отправление',trigger:{kind:'manual'},steps:[
  {kind:'extension',name:'automation.request',config:{method:'POST',url,body:'{{issue.key}}'}},
]});

async function receiver(t:TestContext,onRequest:RequestListener) {
  const server=createServer(onRequest);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{
    server.closeAllConnections();
    return new Promise<void>(resolve=>server.close(()=>resolve()));
  });
  const address=server.address();
  assert.ok(address && typeof address==='object');
  return 'http://127.0.0.1:'+address.port;
}

async function enqueue(f:Fixture,actor:IssueTestUser,projectId:string,ruleId:string,title:string) {
  const issue=await response<Issue>(await f.request(actor,'/projects/'+projectId+'/issues','POST',{title}),201);
  const {id}=await response<{id:string}>(await f.request(actor,'/issues/'+issue.key+'/automation/rules/'+ruleId+'/run','POST',{}),202);
  return id;
}

test('SHIP outgoing request arrives within one second while four NOISY deliveries wait on a local receiver',async t=>{
  withWebhookEnv(t,{OUTBOUND_TIMEOUT_MS:'4000'});
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  let slowHits=0;
  const slow=await receiver(t,req=>{req.resume();slowHits++;});
  let fastAt=0;
  const fast=await receiver(t,(req,res)=>{req.resume();fastAt=performance.now();res.writeHead(200).end('{}');});
  const noisy=await f.project('NOISY',f.outsider);
  const slowRule=await response<AutomationRule>(await f.request(f.outsider,rulesPath(noisy.id),'POST',requestRule(slow)),201);
  const fastRule=await response<AutomationRule>(await f.request(f.admin,rulesPath(f.main.id),'POST',requestRule(fast)),201);
  for (const title of ['Приёмка груза','Сверка маркировки','Отправка с палеты','Проверка накладной']) {
    await enqueue(f,f.outsider,noisy.id,slowRule.id,title);
    assert.equal(await worker.tick(),true);
  }
  await until(()=>slowHits>=2||undefined,'slow requests never connected');
  const last=await enqueue(f,f.admin,f.main.id,fastRule.id,'Срочная отгрузка прибыла');
  const start=performance.now();
  assert.equal(await worker.tick(),true);
  await until(()=>fastAt||undefined,'SHIP delivery never reached the local receiver',8000);
  t.diagnostic('SHIP receiver reached in '+Math.round(fastAt-start)+' ms');
  assert.ok(fastAt-start<1000,'SHIP waited behind hanging NOISY deliveries');
  const {rows}=await f.db.pool.query<{state:string;count:number}>(
    'SELECT state,count(*)::int AS count FROM automation_outgoing_jobs WHERE project_id=$1 GROUP BY state ORDER BY state',[noisy.id]);
  assert.deepEqual(rows,[{state:'queued',count:2},{state:'sending',count:2}]);
  await until(async()=>{
    await worker.tick();
    return (await f.db.pool.query("SELECT FROM automation_runs WHERE id=$1 AND status='success'",[last])).rowCount||undefined;
  },'SHIP did not resume successfully');
});

test('TLS connection expiry retries a POST while a connected stalled POST waits out the separate total deadline',async t=>{
  withWebhookEnv(t,{OUTBOUND_CONNECT_TIMEOUT_MS:'300',OUTBOUND_TIMEOUT_MS:'2200'});
  const f=await issueFixture(t);
  const sockets=new Set<Socket>();
  const silent=createTcpServer(socket=>{
    sockets.add(socket);
    socket.on('close',()=>sockets.delete(socket));
    socket.resume();
  });
  await new Promise<void>(resolve=>silent.listen(0,'127.0.0.1',resolve));
  t.after(()=>{
    for(const socket of sockets)socket.destroy();
    return new Promise<void>(resolve=>silent.close(()=>resolve()));
  });
  const address=silent.address();
  assert.ok(address && typeof address==='object');
  let connected=false;
  const slow=await receiver(t,req=>{req.resume();connected=true;});
  const path=rulesPath(f.main.id);
  const tlsRule=await response<AutomationRule>(await f.request(f.admin,path,'POST',requestRule('https://127.0.0.1:'+address.port)),201);
  const slowRule=await response<AutomationRule>(await f.request(f.admin,path,'POST',requestRule(slow)),201);
  const tls=await enqueue(f,f.admin,f.main.id,tlsRule.id,'Ожидается согласование TLS');
  const http=await enqueue(f,f.admin,f.main.id,slowRule.id,'Доставка без ответа');
  await until(async()=>connected && (await f.db.pool.query(
    "SELECT FROM automation_outgoing_jobs WHERE run_id=$1 AND state='queued' AND attempts=1",[tls])).rowCount||undefined,
  'TLS handshake did not expire on the connection deadline');
  assert.equal((await f.db.pool.query('SELECT state FROM automation_outgoing_jobs WHERE run_id=$1',[http])).rows[0]?.state,'sending');
  const done=await until(async()=>(await f.db.pool.query<{code:string}>(
    "SELECT code FROM automation_runs WHERE id=$1 AND status='failed'",[http])).rows[0],'connected receiver did not time out');
  assert.equal(done.code,'AUTOMATION_DELIVERY_UNCERTAIN');
});

test('a project manager cannot rotate or remove a credential delegated to another actor',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'role:member') WHERE action='automation.manage'");
  const path=rulesPath(f.main.id);
  const body=requestRule('https://warehouse.example.test/dispatch');
  const rule=await response<AutomationRule>(await f.request(f.admin,path,'POST',body),201);
  const credential=path+'/'+rule.id+'/outgoing-credentials/0';
  const put=(user:IssueTestUser,secret:string)=>f.request(user,credential,'PUT',{version:rule.version,secret});
  await response(await put(f.admin,'Bearer '+randomUUID()),200);
  const revision=async()=>(await f.db.pool.query<{revision:string}>(
    'SELECT revision FROM automation_outgoing_credentials WHERE rule_id=$1',[rule.id])).rows[0]!.revision;
  const previous=await revision();
  assert.deepEqual(await response(await f.request(f.member,credential),200),{configured:true});
  await rejected(await put(f.member,'Bearer '+randomUUID()),403,'FORBIDDEN');
  await rejected(await f.request(f.member,credential,'DELETE'),403,'FORBIDDEN');
  assert.equal(await revision(),previous);
  await response(await put(f.admin,'Bearer '+randomUUID()),200);
  assert.notEqual(await revision(),previous);
  assert.equal((await put(f.outsider,'Bearer '+randomUUID())).status,404);
  assert.equal((await put(f.admin,'BAD\r\nHEADER')).status,400);
  const own=await response<AutomationRule>(await f.request(f.member,path,'POST',body),201);
  const ownCredential=path+'/'+own.id+'/outgoing-credentials/0';
  await response(await f.request(f.member,ownCredential,'PUT',{version:own.version,secret:randomUUID()}),200);
  await response(await f.request(f.member,ownCredential,'DELETE'),204);
});
