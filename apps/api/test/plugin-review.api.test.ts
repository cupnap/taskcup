import assert from 'node:assert/strict';
import { createHmac, hkdfSync } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { issueFixture, response } from './issues-fixture';
import { until, withWebhookEnv } from './fixtures/webhooks';

async function remote(t:import('node:test').TestContext) {
  const state={healthy:true,credentials:undefined as undefined|{installationId:string;apiToken:string;sharedSecret:string},calls:[] as {path:string;id:string;version:string;payload:unknown}[]};
  const server=createServer(async (request,reply)=>{
    const chunks:Buffer[]=[];
    for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}');
    if (request.url?.startsWith('/lifecycle/')) {
      if (body.apiToken) state.credentials={...state.credentials,...body};
      reply.writeHead(204).end();
      return;
    }
    state.calls.push({path:request.url!,id:body.id,version:body.version,payload:body.payload});
    if (!state.healthy) {reply.writeHead(503).end();return;}
    reply.writeHead(204).end();
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async ()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const address=server.address();
  assert.ok(address && typeof address==='object');
  return {state,base:'http://127.0.0.1:'+address.port};
}

test('pending plugin work survives update and runs against the new version',async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {state,base}=await remote(t);
  const manifest=(version:string,withQueue=true)=>({schemaVersion:1,kind:'remote',key:'review-queue',name:'Очередь проверки',version,
    author:'Ревью',description:'Проба',scopes:['read'],events:[],modules:[],baseUrl:base,
    triggers:{queues:withQueue?[{key:'updates',path:'/triggers/updates'}]:[]}});
  const wait=async (id:string)=>until(async()=>{
    const job=await response<{status:string;errorCode:string|null}>(await f.request(f.admin,'/admin/plugins/operations/'+id),200);
    return job.status==='pending'?undefined:job;
  },'operation');
  const first=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',{manifest:manifest('1.0.0'),consent:true}),202);
  assert.equal((await wait(first.id)).status,'done');
  const queue=async (text:string)=>response<{id:string}>(await fetch(f.base+'/plugins/queues/updates',{method:'POST',headers:{
    authorization:'Bearer '+state.credentials!.apiToken,'content-type':'application/json'},body:JSON.stringify({payload:{text}})}),202);
  state.healthy=false;
  const queued=await queue('Поступление 14 паллет');
  await until(()=>state.calls.find(call=>call.id===queued.id),'first attempt failed');
  const update=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',{manifest:manifest('1.0.1'),consent:true,expectedVersion:'1.0.0'}),202);
  assert.equal((await wait(update.id)).status,'done');
  state.healthy=true;
  const job=await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{state:string;attempts:number}>(
      'SELECT state,attempts FROM plugin_runtime_jobs WHERE id=$1',[queued.id]);
    return row?.state==='pending' || row?.state==='running' ? undefined : row;
  },'queued job finishes after update');
  assert.equal(job.state,'done');
  assert.ok(job.attempts>=2);
  assert.equal(state.calls.filter(call=>call.id===queued.id).at(-1)?.version,'1.0.1');

  state.healthy=false;
  const parked=await queue('Смена маршрута');
  await until(()=>state.calls.find(call=>call.id===parked.id),'failed attempt before removal of queue module');
  const removed=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',{
    manifest:manifest('1.0.2',false),consent:true,expectedVersion:'1.0.1',
  }),202);
  assert.equal((await wait(removed.id)).status,'done');
  const {rows:[jobBeforeRollback]}=await f.db.pool.query<{state:string;error_code:string}>(
    'SELECT state,error_code FROM plugin_runtime_jobs WHERE id=$1',[parked.id]);
  assert.deepEqual(jobBeforeRollback,{state:'cancelled',error_code:'PLUGIN_MODULE_REMOVED'});
  state.healthy=true;
  const rollback=await response<{id:string}>(await f.request(f.admin,'/admin/plugins/review-queue/rollback','POST',{
    expectedVersion:'1.0.2',consent:true,
  }),202);
  assert.equal((await wait(rollback.id)).status,'done');
  const attempts=state.calls.filter(call=>call.id===parked.id).length;
  const resumed=await queue('Новый маршрут');
  await until(()=>state.calls.find(call=>call.id===resumed.id && call.version==='1.0.1'),'rolled back queue delivers new work');
  assert.equal(state.calls.filter(call=>call.id===parked.id).length,attempts);
});

test('a plugin web trigger accepts an unsigned provider request at a rotatable URL',async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {state,base}=await remote(t);
  const manifest={schemaVersion:1,kind:'remote',key:'review-incoming',name:'Приём доставки',version:'1.0.0',
    author:'Логистика',description:'Принимает вебхуки с информацией о грузах',scopes:['read'],events:[],modules:[],
    baseUrl:base,triggers:{web:[{key:'receive',path:'/triggers/receive'}]}};
  const {id}=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',{manifest,consent:true}),202);
  await until(async()=>{
    const operation=await response<{status:string}>(await f.request(f.admin,'/admin/plugins/operations/'+id),200);
    return operation.status==='done'?true:undefined;
  },'web trigger installed');
  const apiToken=state.credentials!.apiToken;
  const calls=state.calls;
  const provision=(rotate?:boolean)=>fetch(f.base+'/plugins/web-urls/receive',{method:'POST',headers:{
    authorization:'Bearer '+apiToken,'content-type':'application/json',
  },body:JSON.stringify({rotate})});
  const firstUrl=await response<{url:string}>(await provision(),201);
  await response(await f.request(f.admin,'/plugins/web-urls/receive','POST',{}),403);
  const adminPath='/admin/plugins/review-incoming/web-urls/receive';
  await response(await f.request(f.viewer,adminPath,'POST',{}),403);
  await response(await f.request(f.admin,adminPath,'POST',{expectedVersion:'0.3.1',rotate:true}),409);
  const callUrl=(url:string,raw:string,headers:Record<string,string>={})=>fetch(f.base+new URL(url).pathname.replace(/^\/api/,''),{
    method:'POST',headers:{'content-type':'application/json','cookie':'ignore=this',...headers},body:raw,
  });
  const requestBody='{"provider":"Диспетчерская", "count": 14}';
  const accepted=await response<{id:string}>(await callUrl(firstUrl.url,requestBody),202);
  const delivered=await until(()=>calls.find(call=>call.id===accepted.id),'unsigned third party web trigger');
  assert.deepEqual(delivered.payload,{body:requestBody,headers:{'content-type':'application/json'}});
  await response(await provision(),409);
  const newUrl=await response<{url:string}>(await f.request(f.admin,adminPath,'POST',{expectedVersion:'1.0.0',rotate:true}),201);
  assert.notEqual(newUrl.url,firstUrl.url);
  const revoked=await response(await callUrl(firstUrl.url,requestBody),404);
  assert.deepEqual(revoked,await response(await fetch(f.base+'/plugins/web/'+'a'.repeat(43),{method:'POST',body:requestBody}),404));
  await response(await callUrl(newUrl.url,requestBody),202);
  await response(await fetch(f.base+'/plugins/web/bad-url',{method:'POST',body:requestBody}),400);

  const signedManifest={...manifest,version:'1.0.1',triggers:{web:[{
    ...manifest.triggers.web[0],verification:'hmac',headers:['x-carrier-event'],
  }]}};
  const update=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',{
    manifest:signedManifest,consent:true,expectedVersion:'1.0.0',
  }),202);
  await until(async()=>{
    const operation=await response<{status:string}>(await f.request(f.admin,'/admin/plugins/operations/'+update.id),200);
    return operation.status==='done'?true:undefined;
  },'required signature activated');
  await response(await callUrl(newUrl.url,requestBody),404);
  const stamp=Math.floor(Date.now()/1000);
  const hmacKey=Buffer.from(hkdfSync('sha256',state.credentials!.sharedSecret,'','taskcup/plugins/v1/web-trigger',32));
  const signature=stamp+'.'+createHmac('sha256',hmacKey).update(stamp+'.'+requestBody).digest('hex');
  const providerHeaders={'x-taskcup-signature':signature,'x-carrier-event':'shipment.received'};
  await response(await callUrl(newUrl.url,requestBody.trimEnd()+' ',providerHeaders),404);
  const signed=await response<{id:string}>(await callUrl(newUrl.url,requestBody,providerHeaders),202);
  const delivery=await until(()=>calls.find(call=>call.id===signed.id),'signed web trigger delivered');
  assert.deepEqual(delivery.payload,{body:requestBody,headers:{
    'content-type':'application/json','x-carrier-event':'shipment.received',
  }});
});
