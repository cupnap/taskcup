import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { issueFixture, response } from './issues-fixture';
import { until, webhookReceiver, withWebhookEnv } from './fixtures/webhooks';

type RequestRow = {id:string;name:string;status:string;revision:number;requester?:{id:string;name:string}};

test('a user requests an app, only site administrators review requests, and concurrent decisions preserve history', async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const userPath='/plugins/requests';
  const adminPath='/admin/plugins/requests';
  const input={name:'Отчёты по поставкам',description:'Сверка фактических поставок для отдела логистики'};
  const receiver=await webhookReceiver(t,delivery=>delivery.reply.writeHead(204).end());
  const hook={name:'Проверка запросов на установку',url:receiver.url,events:['plugins.request.changed']};
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/webhooks','POST',hook),400);
  await response(await f.request(f.admin,'/admin/webhooks','POST',hook),201);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=ANY($1)',
    [[f.member.id,f.admin.id]]);
  await response(await f.request(f.member,userPath,'POST',{...input,name:'   '}),400);
  const app=await response<RequestRow>(await f.request(f.member,userPath,'POST',input),201);
  assert.equal(app.name,input.name);
  assert.equal(app.status,'pending');
  const own=await response<{items:RequestRow[]}>(await f.request(f.member,userPath),200);
  assert.deepEqual(own.items.map(row=>row.id),[app.id]);
  assert.equal(own.items[0]?.requester,undefined);
  const unrelated=await response<{items:RequestRow[]}>(await f.request(f.viewer,userPath),200);
  assert.deepEqual(unrelated.items,[]);
  await response(await f.request(f.member,adminPath),403);
  await response(await f.request(f.member,adminPath+'/'+app.id,'PATCH',{status:'approved',revision:app.revision}),403);
  await response(await f.request(f.admin,adminPath+'/bad-id','PATCH',{status:'approved',revision:app.revision}),400);
  await response(await f.request(f.admin,adminPath+'/'+randomUUID(),'PATCH',{status:'approved',revision:app.revision}),404);
  const queue=await response<{items:RequestRow[]}>(await f.request(f.admin,adminPath),200);
  assert.deepEqual(queue.items.map(row=>row.id),[app.id]);
  const requester=queue.items[0]?.requester;
  assert.ok(requester?.name);
  assert.equal(requester.id,f.member.id);
  assert.deepEqual(Object.keys(requester).sort(),['id','name']);
  const notices=await f.db.pool.query<{user_id:string}>(`
    SELECT user_id FROM notifications WHERE system_notice='plugins.request.pending'`);
  assert.deepEqual(notices.rows.map(row=>row.user_id),[f.admin.id]);
  const requestedMail=await f.db.pool.query<{user_id:string}>(`
    SELECT user_id FROM mail_delivery WHERE notice_template='plugins.request.pending' AND notice_reference=$1`,[app.id]);
  assert.deepEqual(requestedMail.rows.map(row=>row.user_id),[f.admin.id]);
  const decisions=await Promise.all(['approved','declined'].map(status=>
    f.request(f.admin,adminPath+'/'+app.id,'PATCH',{status,revision:app.revision})));
  assert.deepEqual(decisions.map(result=>result.status).sort(),[200,409]);
  const reviewed=await response<{items:RequestRow[]}>(await f.request(f.member,userPath),200);
  assert.equal(reviewed.items[0]?.revision,app.revision+1);
  assert.notEqual(reviewed.items[0]?.status,'pending');
  const wire=await until(()=>receiver.requests.find(delivery=>delivery.body.objects.some(
    object=>object.kind==='plugin-request' && object.operation===reviewed.items[0]?.status)), 'decision webhook delivered');
  assert.deepEqual(wire.body.objects,[{kind:'plugin-request',id:app.id,operation:reviewed.items[0]?.status}]);
  assert.equal(wire.body.actor,null);
  const mail=await f.db.pool.query(`SELECT 1 FROM mail_delivery WHERE notice_template='plugins.request.decision'
    AND notice_reference=$1 AND user_id=$2`,[app.id,f.member.id]);
  assert.equal(mail.rowCount,1);
});
