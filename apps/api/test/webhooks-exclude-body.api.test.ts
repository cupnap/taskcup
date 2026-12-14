import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {createServer, type ServerResponse} from 'node:http';
import {test, type TestContext} from 'node:test';
import type {WebhookDeliveryDetail, WebhookSubscription} from '@taskcup/shared';
import {createIssue, deliveries, until, webhookPath, withWebhookEnv} from './fixtures/webhooks';
import {issueFixture, rejected, response} from './issues-fixture';

async function receiver(t:TestContext) {
  const received:{body:string;type:unknown;id:unknown;contentType:unknown;signature:string;reply:ServerResponse}[] = [];
  const server = createServer((request,reply)=>{
    const buffers:Buffer[] = [];
    request.on('data',(chunk:Buffer)=>buffers.push(chunk));
    request.on('end',()=>received.push({body:Buffer.concat(buffers).toString(),type:request.headers['x-taskcup-event-type'],
      id:request.headers['x-taskcup-event-id'],contentType:request.headers['content-type'],
      signature:String(request.headers['x-taskcup-signature']),reply}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async ()=>{
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  });
  const address=server.address();
  assert.ok(address && typeof address==='object');
  return {received,url:'http://127.0.0.1:'+address.port};
}

test('excludeBody sends an empty signed webhook for issues matching the subscription query',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  const hook=await receiver(t);
  const path=webhookPath(f);
  const input={name:'Сигнал о складской поставке',url:hook.url,events:['issue.created'],tql:'labels IN (warehouse)',excludeBody:true};
  await rejected(await f.request(f.member,path,'POST',input),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,path,'POST',{...input,excludeBody:'true'}),400,'INVALID_INPUT');
  const {item,secret}=await response<{item:WebhookSubscription;secret:string}>(await f.request(f.admin,path,'POST',input),201);
  assert.equal(item.excludeBody,true);
  await createIssue(f,'Не относится к складу');
  await createIssue(f,'Доставка на северный склад',{labels:['warehouse']});
  const attempt=await until(()=>hook.received[0],'matching callback never arrived');
  assert.equal(attempt.body,'');
  assert.equal(attempt.contentType,undefined);
  assert.equal(attempt.type,'issue.created');
  assert.match(String(attempt.id),/^[\da-f-]{36}$/);
  const [,stamp,mac]=/^t=(\d+),v1=([\da-f]{64})$/.exec(attempt.signature) ?? [];
  assert.equal(mac,createHmac('sha256',secret).update(stamp+'.').digest('hex'));
  attempt.reply.writeHead(200).end('Ответ приёмника');
  const job=await until(async ()=>{
    const rows=await deliveries(f,item.id);
    assert.ok(rows.length<=2);
    return rows.find(row=>row.status==='delivered');
  },'callback status not finalized');
  assert.equal(job.event_id,attempt.id);
  assert.equal(hook.received.length,1);
  const detail=await response<WebhookDeliveryDetail>(await f.request(f.admin,path+'/'+item.id+'/deliveries/'+job.id),200);
  assert.equal(detail.attempts[0]?.requestBody,'');
  assert.equal(detail.attempts[0]?.responseBody,null);
});

test('enabling excludeBody while the destination is failing applies to the queued retry and rejects stale edits',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  const hook=await receiver(t);
  const path=webhookPath(f);
  const {item}=await response<{item:WebhookSubscription}>(await f.request(f.admin,path,'POST',{
    name:'Сверка возвратов',url:hook.url,events:['issue.created'],
  }),201);
  assert.equal(item.excludeBody,false);
  await createIssue(f,'Возврат крупногабаритного груза');
  const first=await until(()=>hook.received[0],'first callback never arrived');
  assert.match(first.body,/Возврат крупногабаритного груза/);
  const detailPath=path+'/'+item.id;
  const update={excludeBody:true,version:item.version};
  await response(await f.request(f.admin,detailPath,'PATCH',update),200);
  await rejected(await f.request(f.admin,detailPath,'PATCH',{...update,excludeBody:false}),409,'WEBHOOK_CHANGED');
  first.reply.writeHead(503).end();
  const second=await until(()=>hook.received[1],'retry never arrived');
  assert.equal(second.body,'');
  second.reply.writeHead(204).end();
  const job=await until(async ()=>(await deliveries(f,item.id)).find(row=>row.status==='delivered'),'retry not recorded');
  assert.equal(job.attempt_count,2);
  assert.equal(second.id,job.event_id);
});
