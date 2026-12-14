import assert from 'node:assert/strict';
import { createHmac, hkdfSync, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { issueFixture, response } from './issues-fixture';
import { until, withWebhookEnv } from './fixtures/webhooks';

test('plugin schedules, web triggers and queued consumers persist per app and resume after re-enabling it', async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  let credentials:{installationId:string;apiToken:string;sharedSecret:string}|undefined;
  const calls:{path:string;id:string;payload:unknown}[]=[];
  let healthy=true;
  const receiver=createServer(async (request,reply)=>{
    const chunks:Buffer[]=[];
    for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (request.url==='/lifecycle/installed') credentials=body;
    if (request.url?.startsWith('/triggers/')) {
      calls.push({path:request.url,id:body.id,payload:body.payload});
      if (!healthy) {reply.writeHead(503).end();return;}
    }
    reply.writeHead(204).end();
  });
  await new Promise<void>(resolve=>receiver.listen(0,'127.0.0.1',resolve));
  t.after(async ()=>{
    receiver.closeAllConnections();
    await new Promise<void>(resolve=>receiver.close(()=>resolve()));
  });
  const address=receiver.address();
  assert.ok(address && typeof address==='object');
  const manifest={
    schemaVersion:1,kind:'remote',key:'stock-runtime',name:'Синхронизация остатков',version:'1.0.0',
    author:'Логистика',description:'Проверяет поступления',scopes:['read'],events:[],modules:[],
    baseUrl:'http://127.0.0.1:'+address.port,
    triggers:{
      scheduled:[{key:'refresh',path:'/triggers/refresh',interval:'fiveMinute'}],
      web:[{key:'receive',path:'/triggers/receive'}],
      queues:[{key:'updates',path:'/triggers/updates'}],
    },
  };
  const job=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',{manifest,consent:true}),202);
  await until(async()=>{
    const item=await response<{status:string}>(await f.request(f.admin,'/admin/plugins/operations/'+job.id),200);
    return item.status==='done'?true:undefined;
  },'plugin activated');
  assert.ok(credentials);
  const {installationId,sharedSecret,apiToken}=credentials;
  const queue='/plugins/queues/updates';
  await response(await f.request(f.member,queue,'POST',{payload:{text:'Поступило 12 мест'}}),403);
  const enqueue=(payload:unknown,requestId?:string)=>fetch(f.base+queue,{method:'POST',headers:{
    authorization:'Bearer '+apiToken,'content-type':'application/json',
  },body:JSON.stringify({payload,requestId})});
  await response(await enqueue('wrong type'),400);
  healthy=false;
  const requestId=randomUUID();
  const payload={text:'Поступило 12 мест',count:12,accepted:true,detail:null};
  const queued=await response<{id:string}>(await enqueue(payload,requestId),202);
  assert.deepEqual(await response(await enqueue(payload,requestId),202),queued);
  await until(()=>calls.find(call=>call.id===queued.id),'first attempt');
  healthy=true;
  await until(()=>calls.filter(call=>call.id===queued.id).length===2?true:undefined,'retry',8000);
  assert.deepEqual(calls.find(call=>call.id===queued.id)?.payload,{text:'Поступило 12 мест',count:12,accepted:true,detail:null});
  const stamp=Math.floor(Date.now()/1000);
  const event={requestId:randomUUID(),payload:'{"message":"Сверка остатков","complete":false}'};
  const signature=createHmac('sha256',Buffer.from(hkdfSync('sha256',sharedSecret,'','taskcup/plugins/v1/web-trigger',32)))
    .update(stamp+'.'+JSON.stringify([installationId,'receive',event.requestId,event.payload])).digest('hex');
  const send=(sig:string,id=installationId)=>fetch(f.base+'/plugins/triggers/'+id+'/receive',{method:'POST',headers:{
    'content-type':'application/json','x-taskcup-signature':sig,
  },body:JSON.stringify(event)});
  await response(await send('invalid'),404);
  await response(await send('invalid','bad-id'),400);
  const sent=await response<{id:string}>(await send(stamp+'.'+signature),202);
  assert.deepEqual(await response(await send(stamp+'.'+signature),202),sent);
  await until(()=>calls.find(call=>call.id===sent.id),'signed web trigger delivered');
  await f.db.pool.query('UPDATE plugin_schedules SET due_at=now() WHERE installation_id=$1',[installationId]);
  await until(()=>calls.find(call=>call.path==='/triggers/refresh'),'scheduled trigger delivered');
  healthy=false;
  const stale=await response<{id:string}>(await enqueue({text:'Доставка недоступна'}),202);
  await until(()=>calls.find(call=>call.id===stale.id),'unavailable dependency attempted');
  await response(await f.request(f.admin,'/admin/plugins/stock-runtime','PATCH',{enabled:false}),202);
  await response(await send(stamp+'.'+signature),404);
  healthy=true;
  const {rows:[paused]}=await f.db.pool.query<{state:string;payload:string}>(
    'SELECT state,payload FROM plugin_runtime_jobs WHERE id=$1',[stale.id]);
  assert.ok(paused?.state==='pending' || paused?.state==='running');
  assert.deepEqual(JSON.parse(paused.payload),{text:'Доставка недоступна'});
  await response(await f.request(f.admin,'/admin/plugins/stock-runtime','PATCH',{enabled:true}),202);
  await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{state:string}>('SELECT state FROM plugin_runtime_jobs WHERE id=$1',[stale.id]);
    return row?.state==='done'?true:undefined;
  },'pending job delivered after re-enable');
  assert.equal(calls.filter(call=>call.id===stale.id).length,2);
  const metrics='/admin/plugins/stock-runtime/runs/metrics';
  await response(await f.request(f.member,metrics),403);
  const counts=await response<{done:number;cancelled:number;attempts:number}>(await f.request(f.admin,metrics),200);
  assert.equal(counts.done,4);
  assert.equal(counts.cancelled,0);
  assert.equal(counts.attempts,6);
});
