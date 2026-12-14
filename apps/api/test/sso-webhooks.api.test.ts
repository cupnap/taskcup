import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue,WebhookDelivery,WebhookSubscription} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {until,webhookReceiver,withWebhookEnv,deliveries} from './fixtures/webhooks';

test('system SSO webhooks deliver allowlisted objects, enforce scope and recheck journal and replay access', async t=>{
  withWebhookEnv(t);
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const receiver = await webhookReceiver(t,({reply})=>reply.writeHead(204).end());
  const events = ['sso.configuration.changed','sso.account.provisioned','sso.signup.confirmed','issue-extras.remote-link.changed'];
  const input = {name:'Журнал единого входа',url:receiver.url,events};
  const project = '/projects/'+f.main.id+'/webhooks';
  await response(await f.request(f.member,'/admin/webhooks','POST',input),403);
  const sub = await response<{item:WebhookSubscription}>(await f.request(f.admin,'/admin/webhooks','POST',input),201);
  assert.deepEqual([...sub.item.events].sort(),[...events].sort());
  const journal = '/admin/webhooks/'+sub.item.id+'/deliveries';
  await response(await f.request(f.admin,project,'POST',input),400);
  const policy = await response<object>(await f.request(f.admin,'/admin/sso/policy'),200);
  await response(await f.request(f.admin,'/admin/sso/policy','PUT',policy),200);
  const provider = await response<{id:string}>(await f.request(f.admin,'/admin/sso/providers','POST',{
    name:'Закрытая конфигурация',protocol:'oidc',enabled:true,jit:true,config:{issuer:'https://id.example.test',clientId:'secret-client'},
    secret:'private-client-credential',
  }),201);
  await f.db.transaction(async tx=>{
    tx.publish({type:'sso.account.provisioned',payload:{providerId:provider.id,userId:f.member.id}});
    tx.publish({type:'sso.signup.confirmed',payload:{userId:f.viewer.id}});
  });
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверить приложение к договору'}),201);
  const link = await response<{id:string}>(await f.request(f.member,'/issues/'+issue.key+'/remote-links','POST',{
    globalId:'warehouse-contract-381',object:{url:'https://warehouse.example.test/contracts/381',title:'Приложение'},
  }),201);
  await until(async()=> (await deliveries(f,sub.item.id)).filter(row=>row.status==='delivered').length===5 || undefined,'SSO and issue-extras delivery');
  const objects = (type:string)=>receiver.requests.filter(r=>r.body.event===type).flatMap(r=>r.body.objects);
  assert.deepEqual(new Set(objects(events[0]!)),new Set([{kind:'sso-configuration',configuration:'policy'},
    {kind:'sso-configuration',configuration:'provider',id:provider.id}]));
  assert.deepEqual(objects(events[1]!),[{kind:'sso-account',id:f.member.id,providerId:provider.id}]);
  assert.deepEqual(objects(events[2]!),[{kind:'sso-account',id:f.viewer.id}]);
  const linked = objects(events[3]!)[0];
  assert.equal(linked?.kind,'issue');
  assert.deepEqual(linked.remoteLinks,[{id:link.id,operation:'created'}]);
  const rows = await response<{items:WebhookDelivery[]}>(await f.request(f.admin,journal),200);
  const ssoRow = rows.items.find(row=>row.eventType==='sso.signup.confirmed');
  assert.equal(rows.items.length,5);
  assert.ok(ssoRow);
  const detail = journal+'/'+ssoRow.id;
  await response(await f.request(f.admin,detail),200);
  await response(await f.request(f.admin,detail+'/retry','POST',{}),201);
  await until(()=>receiver.requests.length===6 || undefined,'authorized replay');
  await f.db.pool.query('UPDATE users SET service_account=true WHERE id=$1',[f.viewer.id]);
  await response(await f.request(f.admin,'/admin/webhooks/'+sub.item.id,'PATCH',{actorId:f.viewer.id}),403);
  // A queue can outlive the delivery actor's SSO permissions. Check again at projection time.
  await f.db.pool.query("UPDATE webhook_subscriptions SET actor_id=$2 WHERE id=$1",[sub.item.id,f.viewer.id]);
  await f.db.transaction(async tx=>{tx.publish({type:'sso.signup.confirmed',payload:{userId:f.outsider.id}});});
  await until(async()=> (await deliveries(f,sub.item.id)).some(row=>row.status==='skipped') || undefined,'permission change skips delivery');
  assert.equal(receiver.requests.length,6);
  await f.db.pool.query("UPDATE webhook_subscriptions SET state='paused',pause_reason='actor_access',actor_id=$2 WHERE id=$1",
    [sub.item.id,f.viewer.id]);
  const denied = await response<{items:WebhookDelivery[]}>(await f.request(f.admin,journal),200);
  assert.deepEqual(denied.items.map(row=>row.eventType),['issue-extras.remote-link.changed']);
  await response(await f.request(f.admin,detail),404);
  await response(await f.request(f.admin,detail+'/retry','POST',{}),404);
});
