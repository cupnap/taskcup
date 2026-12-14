import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {PushPolicy,WebhookSubscription} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {deliveries,until,webhookReceiver,withWebhookEnv} from './fixtures/webhooks';

const events=['push.policy.changed'];

test('Push policy webhooks are system events delivered as a revision to a push administrator',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.db.pool.query('UPDATE users SET service_account=true WHERE id=$1',[f.viewer.id]);
  const dst=await webhookReceiver(t,r=>r.reply.writeHead(204).end());
  const input={name:'Журнал настроек push-уведомлений',url:dst.url,events};
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/webhooks','POST',input),400);
  await response(await f.request(f.admin,'/admin/webhooks','POST',{...input,actorId:f.viewer.id}),403);
  const hook=await response<{item:WebhookSubscription}>(await f.request(f.admin,'/admin/webhooks','POST',input),201);
  const policy=await response<PushPolicy>(await f.request(f.admin,'/admin/push'),200);
  const changed=await response<PushPolicy>(await f.request(f.admin,'/admin/push','PATCH',
    {...policy,additionalHosts:['push.warehouse-dispatch.example.net']}),200);
  const id=hook.item.id;
  await until(async()=>(await deliveries(f,id)).find(row=>row.status==='delivered'),'push policy revision delivered');
  assert.deepEqual(dst.requests[0]?.body.objects,[{kind:'push-policy',version:changed.version}]);
  assert.ok(!JSON.stringify(dst.requests[0]?.body).includes('warehouse-dispatch'));
});
