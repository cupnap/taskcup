import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {DetectionRule,Issue,Retroscan,WebhookAttempt,WebhookObject} from '@taskcup/shared';
import {RetroscanWorker} from '../src/modules/security-detect/retroscan';
import {manualScanQueue,securityAdmin,uploadAttachment,waitForScan} from './fixtures/security-detect';
import {deliveries,until,webhookReceiver,withWebhookEnv} from './fixtures/webhooks';
import {issueFixture,rejected,response} from './issues-fixture';

const topic = ['security-detect.rule.changed','security-detect.retroscan.changed'];
const rules = '/admin/security-detect/rules';
const scans = '/admin/security-detect/retroscans';

test('GR3 DLP lifecycle webhooks deliver only the rule or scan identifier and change to a system subscription',async t=>{
  withWebhookEnv(t);
  const f = await issueFixture(t);
  await securityAdmin(f);
  const worker = f.app.get(RetroscanWorker);
  await worker.onModuleDestroy();
  const queue = await manualScanQueue(f);
  const sink = await webhookReceiver(t,req=>req.reply.writeHead(204).end());
  const webhook = {name:'Реестр изменений DLP',url:sink.url,events:topic};
  const system = '/admin/webhooks';
  const {item} = await response<{item:{id:string}}>(await f.request(f.admin,system,'POST',webhook),201);
  await rejected(await f.request(f.admin,'/projects/'+f.main.id+'/webhooks','POST',webhook),400,'WEBHOOK_EVENT_SCOPE');
  await response(await f.request(f.member,system,'POST',webhook),403);

  const input = {name:'Внутреннее правило закупок',pattern:'КЛЮЧ-[0-9]{4}',keywords:['Секретное приложение'],
    severity:'medium',action:'notify',enabled:true};
  const rule = await response<DetectionRule>(await f.request(f.admin,rules,'POST',input),201);
  const path = rules+'/'+rule.id;
  await response(await f.request(f.admin,path,'PUT',{...input,version:rule.version+1}),409);
  await response(await f.request(f.admin,path,'PUT',{...input,version:rule.version,name:'Внутренний реестр'}),200);
  await response(await f.request(f.admin,path,'DELETE'),204);

  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Складская ведомость'}),201);
  const attachment = await uploadAttachment(f,issue.key,'комментарий к ведомости.txt','Записи за декабрь');
  await waitForScan(f,attachment.id);
  const completed = await response<Retroscan>(await f.request(f.admin,scans,'POST',{projectId:f.main.id}),201);
  const completionCount = async () => {
    const {rows:[count]} = await f.db.pool.query<{n:number}>(`SELECT count(*)::int AS n FROM outbox_events
      WHERE type='security-detect.retroscan.changed' AND payload->>'id'=$1 AND payload->>'state'='completed'`,[completed.id]);
    return count!.n;
  };
  const cancelled = await response<Retroscan>(await f.request(f.admin,scans,'POST',{projectId:null}),201);
  await response(await f.request(f.admin,scans+'/'+cancelled.id,'PATCH',{state:'cancelled',version:cancelled.version}),200);
  while (await worker.advance()) { /* drain the small project */ }
  const progress = async () => response<Retroscan>(await f.request(f.admin,scans+'/'+completed.id),200);
  assert.equal((await progress()).state,'running');
  assert.equal(await completionCount(),0,'a queued attachment does not mean that the scan completed');
  await queue.drain();
  await until(async()=>{
    await worker.advance();
    return (await progress()).state==='completed' ? true : undefined;
  },'scan completes after checking the attachment');
  assert.deepEqual(await Promise.all([worker.advance(),worker.advance()]),[false,false]);
  assert.equal(await completionCount(),1);

  const route = system+'/'+item.id+'/deliveries/';
  const rows = await until(async()=>{
    const found = await deliveries(f,item.id);
    return found.length>=7 && found.every(row=>row.status==='delivered') ? found : undefined;
  },'all seven rule and scan changes delivered',10_000);
  const objectsFor = (id:string) => sink.requests.flatMap(req=>req.body.objects).filter(object=>'id' in object && object.id===id);
  const ruleObjects:unknown[] = ['create','update','delete'].map(operation=>({kind:'dlp-rule',id:rule.id,operation}));
  const scanObjects = (id:string,state:string):unknown[] => ['queued',state].map(change=>({kind:'dlp-retroscan',id,state:change}));
  // System notices can be delivered concurrently. The outbox retains the transaction order.
  const sorted = (objects:unknown[]) => objects.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
  assert.deepEqual(sorted(objectsFor(rule.id)),sorted(ruleObjects));
  assert.deepEqual(sorted(objectsFor(completed.id)),sorted(scanObjects(completed.id,'completed')));
  assert.deepEqual(sorted(objectsFor(cancelled.id)),sorted(scanObjects(cancelled.id,'cancelled')));
  const {rows:changes} = await f.db.pool.query<{operation:string}>(`SELECT payload->>'operation' AS operation FROM outbox_events
    WHERE type='security-detect.rule.changed' AND payload->>'id'=$1 ORDER BY position`,[rule.id]);
  assert.deepEqual(changes.map(change=>change.operation),['create','update','delete']);
  assert.equal(sink.requests.filter(req=>req.body.event===topic[0]).length,3);
  assert.equal(sink.requests.filter(req=>req.body.event===topic[1]).length,4);
  assert.equal(rows.length,7);
  for (const row of rows) {
    const detail = await response<{attempts:WebhookAttempt[]}>(await f.request(f.admin,route+row.id),200);
    const {objects} = JSON.parse(detail.attempts[0]!.requestBody!) as {objects:WebhookObject[]};
    assert.deepEqual(objects,sink.requests.find(req=>req.body.id===row.event_id)?.body.objects);
  }
  await response(await f.request(f.member,route+rows[0]!.id),403);
  await f.db.pool.query("INSERT INTO directory_global_grants(action,all_users) VALUES('webhook.manage',true)");
  await response(await f.request(f.member,system+'/'+item.id),200);
  assert.deepEqual(await response(await f.request(f.member,route+rows[0]!.id),404),
    await response(await f.request(f.member,route+crypto.randomUUID()),404));

  await securityAdmin(f,f.viewer.id);
  await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
  const afterRevocation = await response<DetectionRule>(await f.request(f.viewer,rules,'POST',input),201);
  const {rows:[event]} = await f.db.pool.query<{id:string}>(`SELECT id FROM outbox_events
    WHERE type='security-detect.rule.changed' AND payload->>'id'=$1`,[afterRevocation.id]);
  assert.ok(event);
  await until(async()=> (await deliveries(f,item.id)).find(row=>row.event_id===event.id && row.status==='cancelled'),
    'delivery cancelled after administrator access was revoked');
  assert.equal(objectsFor(afterRevocation.id).length,0);
});
