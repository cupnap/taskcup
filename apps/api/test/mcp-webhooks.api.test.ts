import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {McpSettings,WebhookDelivery,WebhookSubscription} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {deliveries,until,webhookReceiver,withWebhookEnv} from './fixtures/webhooks';

const events=['mcp.settings.changed'];
test('MCP settings webhooks require a system subscription and a delivery actor with current MCP administration rights',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query('UPDATE users SET service_account=true WHERE id=$1',[f.viewer.id]);
  const dst=await webhookReceiver(t,r=>r.reply.writeHead(204).end());
  const input={name:'Журнал изменений интеграций',url:dst.url,events};
  await response(await f.request(f.member,'/admin/webhooks','POST',input),403);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/webhooks','POST',input),400);
  await response(await f.request(f.admin,'/admin/webhooks','POST',{...input,actorId:f.viewer.id}),403);
  const hook=await response<{item:WebhookSubscription}>(await f.request(f.admin,'/admin/webhooks','POST',input),201);
  await response(await f.request(f.admin,'/admin/webhooks/'+hook.item.id,'PATCH',{actorId:f.viewer.id}),403);
});

test('MCP settings delivery and replay expose only the revision and stop after the delivery actor loses rights',async t=>{
  withWebhookEnv(t,{WEBHOOK_RETRY_BASE_MS:'60000'});
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.member.id]);
  let status=204;
  const dst=await webhookReceiver(t,r=>r.reply.writeHead(status).end());
  const sub=await response<{item:WebhookSubscription}>(await f.request(f.admin,'/admin/webhooks','POST',
    {name:'Контроль настроек MCP',url:dst.url,events}),201);
  const settings=await response<McpSettings>(await f.request(f.admin,'/admin/mcp'),200);
  const previous=await response<McpSettings>(await f.request(f.admin,'/admin/mcp','PUT',
    {...settings,allowedDomains:['classified-customer.example.test'],allowApiTokens:false}),200);
  const id=sub.item.id;
  const original=await until(async()=>(await deliveries(f,id)).find(row=>row.status==='delivered'),'MCP revision delivered');
  const journal='/admin/webhooks/'+id+'/deliveries';
  const detail=journal+'/'+original.id;
  assert.deepEqual(dst.requests[0]?.body.objects,[{kind:'mcp-settings',version:previous.version}]);
  const attempt=await response(await f.request(f.admin,detail),200);
  for(const privateValue of ['classified-customer.example.test','allowedDomains','allowApiTokens'])
    assert.ok(!JSON.stringify(attempt).includes(privateValue));
  const replay=await response<WebhookDelivery>(await f.request(f.admin,detail+'/retry','POST',{}),201);
  await until(async()=>(await deliveries(f,id)).find(row=>row.id===replay.id && row.status==='delivered'),'MCP revision replayed');
  assert.deepEqual(dst.requests[1]?.body,dst.requests[0]?.body);
  status=503;
  await response(await f.request(f.admin,'/admin/mcp','PUT',{...previous,allowedDomains:[]}),200);
  const pending=await until(async()=>(await deliveries(f,id)).find(row=>row.status==='retry'),'receiver unavailable');
  await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
  await f.db.pool.query('UPDATE webhook_deliveries SET available_at=now() WHERE id=$1',[pending.id]);
  await until(async()=>(await deliveries(f,id)).find(row=>row.id===pending.id && row.status==='cancelled'),'pending retry cancelled');
  const hidden=await response<{items:unknown[];nextCursor:string|null}>(await f.request(f.member,journal),200);
  assert.deepEqual(hidden,{items:[],nextCursor:null});
  await response(await f.request(f.member,detail),404);
  await response(await f.request(f.member,detail+'/retry','POST',{}),404);
  assert.equal(dst.requests.length,3);
});
