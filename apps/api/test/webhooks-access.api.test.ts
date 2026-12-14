import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page, WebhookDelivery, WebhookDeliveryDetail, WebhookSubscription } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';
import {
  createIssue, deliveries, subscribe, until, updateIssue, webhookPath, webhookReceiver, webhookIssueId, withWebhookEnv,
  type WebhookFixture,
} from './fixtures/webhooks';

async function serviceAccount(f: WebhookFixture) {
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const bot = await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Робот сверки'}),201);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/members','POST',{userId:bot.id,role:'viewer'}),201);
  return bot;
}

async function restrict(f: WebhookFixture, key: string, principals: string[]) {
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',
    {name:'Закрытая сверка',principals}),201);
  await response(await f.request(f.admin,'/issues/'+key+'/security','PUT',{levelId:level.id}),204);
}

async function publishBatch(f: WebhookFixture, ids: string[]) {
  await f.db.transaction(async ({publish}) => {
    for (const issueId of ids) publish({type:'issue.updated',payload:{projectId:f.main.id,issueId,actorId:f.admin.id,fields:['title']}});
  });
}

test('system webhook delivery edits bind ownership and human actor assignment to the editor', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const bot = await serviceAccount(f);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.outsider.id]);
  const {item} = await response<{item:WebhookSubscription}>(await f.request(f.admin,'/admin/webhooks','POST',{
    name:'Сверка реестра',url:'http://127.0.0.1:1/registry',events:['issue.updated'],actorId:bot.id,enabled:false,
  }),201);
  const path = '/admin/webhooks/'+item.id;
  const patch = (editor: typeof f.admin, body: object) => f.request(editor,path,'PATCH',body);
  const ownerEdit = await response<WebhookSubscription>(await patch(f.admin,{url:item.url+'/nightly'}),200);
  assert.deepEqual([ownerEdit.ownerId,ownerEdit.actorId],[f.admin.id,bot.id]);

  await rejected(await patch(f.outsider,{actorId:f.admin.id,url:item.url+'/reconciliation'}),422,'WEBHOOK_ACTOR_UNAVAILABLE');
  const unchanged = await response<WebhookSubscription>(await f.request(f.admin,path),200);
  assert.deepEqual([unchanged.ownerId,unchanged.actorId,unchanged.url],[f.admin.id,bot.id,ownerEdit.url]);

  const delegated = await response<WebhookSubscription>(await patch(f.outsider,{events:['issue.created']}),200);
  assert.deepEqual([delegated.ownerId,delegated.actorId],[f.outsider.id,bot.id]);
  const self = await response<WebhookSubscription>(await patch(f.admin,{actorId:null}),200);
  assert.deepEqual([self.ownerId,self.actorId],[f.admin.id,f.admin.id]);
});

test('without TQL a security level excludes a single issue and its ID from a mixed batch', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const bot = await serviceAccount(f);
  const receiver = await webhookReceiver(t,({reply}) => { reply.writeHead(204).end(); });
  const hidden = await createIssue(f,'Закрытая проверка реестра');
  const visible = await createIssue(f,'Открытая сверка позиций');
  await restrict(f,hidden.key,['user:'+f.admin.id]);
  const hook = await subscribe(f,receiver.url,{actorId:bot.id});
  await updateIssue(f,hidden.key,{title:'Внутренняя сверка завершена'});
  await publishBatch(f,[hidden.id,visible.id]);
  const jobs = await until(async () => {
    const rows = await deliveries(f,hook.id);
    return rows.length === 2 && rows.every(row => ['skipped','delivered'].includes(row.status)) ? rows : undefined;
  },'both deliveries finished');
  const [single,batch] = jobs;
  assert.ok(single && batch);
  await t.test('the single issue delivery was skipped', () => {
    assert.equal(single.status,'skipped');
    assert.ok(!receiver.requests.some(request => request.body.id===single.event_id));
  });
  await t.test('the mixed batch omits the hidden ID throughout the payload', () => {
    assert.equal(batch.status,'delivered');
    const requests = receiver.requests.filter(request => request.body.id===batch.event_id);
    assert.equal(requests.length,1);
    const {body} = requests[0]!;
    assert.ok(!JSON.stringify(body).includes(hidden.id));
    assert.deepEqual(body.objects.map(webhookIssueId),[visible.id]);
  });
});

test('actor-access pause preserves the owner and system administrator journal with reader-visible details', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const bot = await serviceAccount(f);
  const receiver = await webhookReceiver(t,({reply}) => { reply.writeHead(200).end('Принято'); });
  const hidden = await createIssue(f,'Закрытое расхождение');
  const visible = await createIssue(f,'Обычная сверка');
  const hook = await subscribe(f,receiver.url,{actorId:bot.id});
  const path = webhookPath(f)+'/'+hook.id;
  const journal = path+'/deliveries';
  await publishBatch(f,[hidden.id,visible.id]);
  const job = await until(async () => (await deliveries(f,hook.id)).find(row => row.status === 'delivered'),'batch delivered');
  assert.equal(receiver.requests[0]?.body.objects.length,2);
  await restrict(f,hidden.key,['user:'+f.admin.id]);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.member.id]);
  await f.db.pool.query("UPDATE project_members SET role='admin' WHERE project_id=$1 AND user_id=ANY($2::uuid[])",[f.main.id,[f.member.id,f.viewer.id]]);
  await response(await f.request(f.admin,'/service-accounts/'+bot.id,'PATCH',{active:false}),200);
  await until(async () => {
    const sub = await response<WebhookSubscription>(await f.request(f.admin,path),200);
    return sub.state==='paused' && sub.pauseReason==='actor_access' ? sub : undefined;
  },'subscription paused for inactive actor');
  await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
  for (const reader of [f.admin,f.member]) {
    const page = await response<Page<WebhookDelivery>>(await f.request(reader,journal),200);
    assert.deepEqual(page.items.map(row => row.id),[job.id]);
    const detail = await response<WebhookDeliveryDetail>(await f.request(reader,journal+'/'+job.id),200);
    const attempt = detail.attempts[0]!;
    assert.ok(attempt.requestBody);
    assert.ok(attempt.requestBody.includes(visible.id));
    assert.equal(attempt.requestBody.includes(hidden.id),reader.id===f.admin.id);
    if (reader.id===f.member.id) assert.equal(attempt.responseBody,null);
    await rejected(await f.request(reader,journal+'/'+job.id+'/retry','POST',{}),409,'WEBHOOK_NOT_ACTIVE');
  }
  assert.deepEqual((await response<Page<WebhookDelivery>>(await f.request(f.viewer,journal),200)).items,[]);
  await rejected(await f.request(f.viewer,journal+'/'+job.id),404,'NOT_FOUND');
  assert.equal((await deliveries(f,hook.id)).length,1);
});

test('replacing a destination clears the previous recipient’s health history', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const hook = await subscribe(f,'http://127.0.0.1:1/legacy',{enabled:false});
  await f.db.pool.query(`UPDATE webhook_subscriptions SET last_success_at=now()-interval '2 hours',
    last_failure_at=now(),failure_since=now()-interval '1 hour' WHERE id=$1`,[hook.id]);
  const path = webhookPath(f)+'/'+hook.id;
  const rename = await response<WebhookSubscription>(await f.request(f.admin,path,'PATCH',{name:'Новый реестр'}),200);
  assert.ok(rename.lastSuccessAt && rename.lastFailureAt && rename.failureSince);
  const moved = await response<WebhookSubscription>(await f.request(f.admin,path,'PATCH',{url:hook.url+'/v2'}),200);
  assert.deepEqual([moved.lastSuccessAt,moved.lastFailureAt,moved.failureSince],[null,null,null]);
});
