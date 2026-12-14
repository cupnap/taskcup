import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { io } from 'socket.io-client';
import type { AutomationRun, DeliveredEvent, IssueComment, Page, WebhookDelivery, WebhookDeliveryDetail } from '@taskcup/shared';
import {AutomationWorker} from '../src/modules/automation/worker';
import {WebhookProjection} from '../src/modules/webhooks';
import { issueFixture, rejected, response } from './issues-fixture';
import {createIssue, deliveries, subscribe, until, webhookPath, webhookReceiver, withWebhookEnv} from './fixtures/webhooks';

const body = 'Отдельный реестр: ошибка при приёмке фуры № 327 в Нижнем Новгороде.';

test('comment webhook skips unauthorized targets, conceals journal metadata and rechecks retries after group revocation', async t => {
  withWebhookEnv(t,{WEBHOOK_RETRY_BASE_MS:'60000'});
  const f = await issueFixture(t);
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Внутренний контроль отгрузок') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members VALUES($1,$2)',[group!.id,f.admin.id]);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const bot = await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Робот грузового реестра'}),201);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/members','POST',{userId:bot.id,role:'viewer'}),201);
  const receiver = await webhookReceiver(t,({path,body:event,reply})=>{
    reply.writeHead(path === '/allowed' && event.event === 'issue.commented' ? 503 : 200).end(JSON.stringify(event));
  });
  const events = ['issue.commented','issue.comment.deleted'] as const;
  const allowed = await subscribe(f,receiver.url+'/allowed',{events:[...events]});
  const denied = await subscribe(f,receiver.url+'/denied',{actorId:bot.id,events:[...events]});
  const issue = await createIssue(f,'Разгрузка секции Т-12');
  const comments = '/issues/'+issue.key+'/comments';
  const {id} = await response<IssueComment>(await f.request(f.admin,comments,'POST',{body,visibility:{type:'group',id:group!.id}}),201);
  const pending = await until(async ()=>(await deliveries(f,allowed.id)).find(d=>d.status==='retry'),'first request is waiting to retry');
  const deniedJob = await until(async ()=>(await deliveries(f,denied.id)).find(d=>['delivered','skipped'].includes(d.status)),'denied hook had the opportunity to deliver');
  assert.equal(deniedJob.status,'skipped');
  assert.deepEqual(receiver.requests.map(r=>r.path),['/allowed']);
  const object = receiver.requests[0]!.body.objects[0];
  assert.ok(object?.kind==='issue');
  assert.equal(object.comment?.body,body);
  assert.ok(!JSON.stringify(receiver.requests[0]!.body).includes(group!.id));
  const journal = webhookPath(f)+'/'+allowed.id+'/deliveries';
  const detail = await response<WebhookDeliveryDetail>(await f.request(f.admin,journal+'/'+pending.id),200);
  assert.ok(detail.attempts[0]?.requestBody?.includes(body));

  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1',[group!.id]);
  assert.deepEqual(await response<Page<WebhookDelivery>>(await f.request(f.admin,journal+'?limit=1'),200),{items:[],nextCursor:null});
  const hidden = await f.request(f.admin,journal+'/'+pending.id);
  const missing = await f.request(f.admin,journal+'/'+randomUUID());
  assert.equal(hidden.status,404);
  assert.equal(missing.status,404);
  assert.deepEqual(await hidden.json(),await missing.json());
  await rejected(await f.request(f.admin,journal+'/'+pending.id+'/retry','POST',{}),404,'NOT_FOUND');
  await f.db.pool.query('UPDATE webhook_deliveries SET available_at=now() WHERE id=$1',[pending.id]);
  await until(async ()=>(await deliveries(f,allowed.id)).find(d=>d.id===pending.id && d.status==='skipped'),'retry with revoked visibility was skipped');
  assert.equal(receiver.requests.length,1);

  await f.db.pool.query('INSERT INTO permission_group_members VALUES($1,$2)',[group!.id,f.admin.id]);
  await response(await f.request(f.admin,comments+'/'+id,'DELETE'),204);
  await until(()=>receiver.requests.find(r=>r.body.event==='issue.comment.deleted'),'authorized deletion event was sent');
  const removed = await until(async ()=>(await deliveries(f,denied.id)).find(d=>d.id!==deniedJob.id && ['skipped','delivered'].includes(d.status)),
    'unauthorized deletion job finished');
  assert.equal(removed.status,'skipped');
  const tombstone = receiver.requests.find(r=>r.body.event==='issue.comment.deleted')?.body.objects[0];
  assert.ok(tombstone?.kind==='issue');
  assert.deepEqual(tombstone.comment,{id});
});

test('realtime comment events require membership and strip event audience metadata', async t => {
  const f = await issueFixture(t);
  const issue = await createIssue(f,'Проверка сканеров в зоне выдачи');
  const join = async (cookie:string) => {
    const client = io(new URL(f.base).origin,{transports:['websocket'],autoConnect:false,reconnection:false,
      extraHeaders:{cookie,origin:'http://taskcup.test'}});
    t.after(()=>{client.disconnect();});
    await new Promise<void>((resolve,reject)=>{client.once('connect',resolve);client.once('connect_error',reject);client.connect();});
    assert.deepEqual(await client.timeout(2000).emitWithAck('project.subscribe',{projectId:f.main.id}),{ok:true});
    const events:DeliveredEvent[] = [];
    client.on('project.event',(event:DeliveredEvent)=>{events.push(event);});
    return events;
  };
  const [allowed,denied] = await Promise.all([join(f.member.cookie),join(f.viewer.cookie)]);
  const path = '/issues/'+issue.key+'/comments';
  const {id} = await response<IssueComment>(await f.request(f.member,path,'POST',{body,visibility:{type:'internal'}}),201);
  await response(await f.request(f.member,path+'/'+id,'DELETE'),204);
  const publicComment = await response<IssueComment>(await f.request(f.member,path,'POST',{body:'Проверка завершена. Открыли выдачу.'}),201);
  const eventFor = (events:DeliveredEvent[],commentId:string) => events.filter(e=>'commentId' in e.payload && e.payload.commentId===commentId);
  await until(()=>eventFor(denied,publicComment.id)[0],'viewer receives following public comment event');
  assert.deepEqual(eventFor(denied,id),[]);
  const deletion = eventFor(allowed,id).find(event=>event.type==='issue.comment.deleted');
  assert.ok(deletion);
  assert.ok(!('commentAccess' in deletion.payload));

  const beforeRestriction = denied.length;
  const publicPath = path+'/'+publicComment.id;
  await response(await f.request(f.member,publicPath,'PATCH',{
    body,version:publicComment.version,visibility:{type:'internal'},
  }),200);
  const refresh = await until(()=>denied.slice(beforeRestriction).find(event=>event.type==='permissions.changed'),
    'former readers can invalidate the previously public card');
  assert.deepEqual(refresh.payload,{projectId:f.main.id});
  assert.equal(eventFor(denied,publicComment.id).length,1);
  await rejected(await f.request(f.viewer,publicPath),404,'NOT_FOUND');
});

test('automation checks both rule sources and journal readers against the comment after its queued run completes', async t => {
  const f = await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  await f.db.pool.query("UPDATE project_members SET role='admin' WHERE project_id=$1 AND user_id=$2",[f.main.id,f.member.id]);
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Группа контроля выгрузок') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members VALUES($1,$2)',[group!.id,f.admin.id]);
  const prefix = '/projects/'+f.main.id+'/automation';
  const rule = await response<{id:string}>(await f.request(f.admin,prefix+'/rules','POST',{
    name:'Проверить отметку об отгрузке', enabled:true, trigger:{kind:'events',events:['issue.commented']},
    steps:[{kind:'condition',condition:{kind:'field',field:'title',operator:'empty',value:''}}],
  }),201);
  const denied = await response<{id:string}>(await f.request(f.member,prefix+'/rules','POST',{
    name:'Сверка подтверждения', enabled:true, trigger:{kind:'events',events:['issue.commented']},
    steps:[{kind:'condition',condition:{kind:'field',field:'title',operator:'empty',value:''}}],
  }),201);
  const issue = await createIssue(f,'Отгрузка в Переславль');
  const path = '/issues/'+issue.key+'/comments';
  const comment = await response<IssueComment>(await f.request(f.admin,path,'POST',{body,visibility:{type:'group',id:group!.id}}),201);
  const run = await until(async ()=> (await f.db.pool.query<{id:string}>('SELECT id FROM automation_runs WHERE rule_id=$1',[rule.id])).rows[0],
    'allowed rule enqueues after the private comment');
  assert.equal((await f.db.pool.query('SELECT id FROM automation_runs WHERE rule_id=$1',[denied.id])).rowCount,0);
  assert.equal(await f.app.get(AutomationWorker).tick(),true);
  const journal = prefix+'/runs?limit=1';
  const result = await response<Page<AutomationRun>>(await f.request(f.admin,journal),200);
  assert.equal(result.items[0]?.id,run.id);
  assert.ok(!JSON.stringify(result).includes(comment.id));
  assert.deepEqual(await response(await f.request(f.member,journal),200),{items:[],nextCursor:null});
  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1',[group!.id]);
  assert.deepEqual(await response(await f.request(f.admin,journal),200),{items:[],nextCursor:null});
});

test('public webhook subscriptions carry only the authorized pin and reaction mutations', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const issue = await createIssue(f,'Пломбы зоны комплектации');
  const receiver = await webhookReceiver(t,({reply})=>{reply.writeHead(200).end();});
  const events = ['comment.pin.changed','comment.reaction.changed'] as const;
  const hook = await subscribe(f,receiver.url,{events:[...events]});
  await rejected(await f.request(f.admin,webhookPath(f),'POST',{
    name:'Мусорная подписка',url:receiver.url,events:['comment.reaction.unknown'],
  }),400,'INVALID_INPUT');
  const path = '/issues/'+issue.key+'/comments';
  const comment = await response<IssueComment>(await f.request(f.admin,path,'POST',{body,visibility:{type:'role',id:'admin'}}),201);
  const ref = path+'/'+comment.id;
  await response(await f.request(f.admin,ref+'/pin','PUT'),200);
  await response(await f.request(f.admin,ref+'/reactions/thumbs-up','PUT'),200);
  await response(await f.request(f.admin,ref+'/reactions/thumbs-up','DELETE'),200);
  await until(async ()=>{
    const rows = await deliveries(f,hook.id);
    return rows.length===3 && rows.every(row=>row.status==='delivered') ? rows : undefined;
  },'pin and both reaction deliveries are complete');
  const pin = receiver.requests.find(r=>r.body.event===events[0])?.body.objects[0];
  assert.ok(pin?.kind==='issue');
  assert.deepEqual(pin.comment,{id:comment.id,pinned:true});
  const reactionStates = receiver.requests.filter(r=>r.body.event===events[1]).map(r=>{
    const [object] = r.body.objects;
    assert.ok(object?.kind==='issue');
    assert.deepEqual(object.comment,{id:comment.id,reaction:'thumbs-up',reacted:object.comment?.reacted});
    return object.comment?.reacted;
  });
  assert.deepEqual(new Set(reactionStates),new Set([true,false]));
});

test('webhook admission rejects an automation result when its comment audience changes during projection', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  const worker = f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  const receiver = await webhookReceiver(t,({reply})=>{reply.writeHead(200).end();});
  const hook = await subscribe(f,receiver.url,{events:['automation.run.finished']});
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Контроль зоны консолидации') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members VALUES($1,$2)',[group!.id,f.admin.id]);
  const rule = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/automation/rules','POST',{
    name:'Сверить закрытый журнал приёмки',enabled:true,trigger:{kind:'events',events:['issue.commented']},
    steps:[{kind:'condition',condition:{kind:'field',field:'title',operator:'empty',value:''}}],
  }),201);
  const issue = await createIssue(f,'Временная зона консолидации');
  await response(await f.request(f.admin,'/issues/'+issue.key+'/comments','POST',{body,visibility:{type:'group',id:group!.id}}),201);
  await until(async ()=>(await f.db.pool.query('SELECT FROM automation_runs WHERE rule_id=$1',[rule.id])).rowCount || undefined,
    'automation rule is queued');

  const projection = f.app.get(WebhookProjection);
  const build = projection.build.bind(projection);
  let projected = false;
  let resume!:()=>void;
  const permit = new Promise<void>(resolve=>{resume=resolve;});
  projection.build = async (...args) => {
    const result = await build(...args);
    if (args[2].subscription_id===hook.id && 'body' in result && result.body) {
      projected = true;
      await permit;
    }
    return result;
  };
  try {
    assert.equal(await worker.tick(),true);
    await until(()=>projected || undefined,'authorized private automation result reaches the preflight boundary');
    await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1',[group!.id]);
    resume();
    const terminal = await until(async ()=>(await deliveries(f,hook.id)).find(d=>d.status==='delivered' || d.status==='skipped'),
      'admission or reprojection reached a terminal result');
    assert.equal(terminal.status,'skipped');
    assert.equal(receiver.requests.length,0);
  } finally {
    resume();
    projection.build = build;
  }
});
