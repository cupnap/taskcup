import {MailNotices} from '../src/modules/mail';
import {localizationText} from '@taskcup/shared';
import {AutomationNotices} from '../src/modules/automation/notices';
import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {issueFixture,response} from './issues-fixture';
import {deliveries,subscribe,until,webhookReceiver,withWebhookEnv} from './fixtures/webhooks';

test('automation webhooks and journal disclose only allowed fields and recheck revoked management rights',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  const receiver=await webhookReceiver(t,r=>r.reply.writeHead(204).end());
  const sub=await subscribe(f,receiver.url,{events:['automation.rule.changed']});
  const project='/projects/'+f.main.id;
  const rule=await response<{id:string;version:number}>(await f.request(f.admin,project+'/automation/rules','POST',
    {name:'Конфиденциальный шаблон',trigger:{kind:'manual'},steps:[{kind:'comment',body:'Скрытый текст'}]}),201);
  await until(()=>receiver.requests.length || undefined,'public rule change');
  assert.deepEqual(receiver.requests[0]?.body.objects,[{kind:'automation-rule',id:rule.id,operation:'create'}]);
  await f.db.pool.query("UPDATE permission_rules SET principals='{}' WHERE action='automation.manage'");
  await f.db.transaction(async tx=>{tx.publish({type:'automation.rule.changed',payload:{ruleId:rule.id,projectId:f.main.id,operation:'update'}});});
  await until(async()=>(await deliveries(f,sub.id)).find(d=>d.status==='skipped'),'delivery actor no longer manages rules');
  assert.equal(receiver.requests.length,1);
  const log=await response<{items:unknown[]}>(await f.request(f.admin,project+'/webhooks/'+sub.id+'/deliveries'),200);
  assert.deepEqual(log.items,[]);
});

test('a failed run enqueues one notice for the verified owner and ignores duplicate delivery and stale ownership',async t=>{
  const f=await issueFixture(t);
  const rule=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/automation/rules','POST',
    {name:'Сбой маршрута',trigger:{kind:'manual'},steps:[{kind:'comment',body:'Проверка'}]}),201);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.admin.id]);
  const run=randomUUID();
  await f.db.pool.query(`INSERT INTO automation_runs(id,rule_id,rule_version,source,status,project_id) VALUES($1,$2,1,$3,'failed',$4)`,
    [run,rule.id,randomUUID(),f.main.id]);
  await f.db.transaction(async tx=>{tx.publish({type:'automation.run.finished',payload:{ruleId:rule.id,runId:run,projectId:f.main.id,status:'failed'}});});
  await until(async()=>(await f.db.pool.query('SELECT id FROM mail_delivery WHERE user_id=$1',[f.admin.id])).rows[0],'verified owner receives failure notice');
  assert.equal((await f.db.pool.query('SELECT id FROM mail_delivery WHERE user_id=$1',[f.admin.id])).rowCount,1);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const notices = f.app.get(MailNotices);
  for (const language of ['de', 'id', 'fa'] as const) {
    const actor = {id: f.admin.id, sysadmin: true, sessionId: '', language};
    const failed = await notices.render('automation.failure', run, actor, f.db.pool);
    assert.equal(failed?.text, localizationText(language, 'notice.automation.failure.body'));
    const budget = await notices.render('automation.budget', '2026-12/80', actor, f.db.pool);
    assert.equal(budget?.text, localizationText(language, 'notice.automation.budget.body')?.replace('{threshold}', '80'));
    assert.ok(budget?.html?.includes('lang="' + language + '"'));
  }
  assert.equal(await notices.render('automation.budget', '2026-12/80',
    {id: f.member.id, sysadmin: false, sessionId: '', language: 'de'}, f.db.pool), undefined);
});

test('verified rule owner with a hidden branch target receives no failure mail',async t=>{
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id;
  const rule=await response<{id:string}>(await f.request(f.admin,path+'/automation/rules','POST',
    {name:'Сверка счетов',ownerId:f.member.id,trigger:{kind:'manual'},steps:[{kind:'comment',body:'Сверено'}]}),201);
  const issue=await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Закрытый счёт'}),201);
  const level=await response<{id:string}>(await f.request(f.admin,path+'/permission-levels','POST',
    {name:'Для руководителя',principals:['user:'+f.admin.id]}),201);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2',[level.id,issue.id]);
  assert.equal((await f.request(f.member,'/issues/'+issue.key)).status,404);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.member.id]);
  const notices=f.app.get(AutomationNotices);
  const run=randomUUID();
  await f.db.pool.query(`INSERT INTO automation_runs(id,rule_id,rule_version,source,status,project_id,trace) VALUES($1,$2,1,$3,'failed',$4,$5)`,
    [run,rule.id,randomUUID(),f.main.id,JSON.stringify([{step:0,issueId:issue.id}])]);
  await notices.enqueue({type:'automation.run.finished',id:randomUUID(),payload:{ruleId:rule.id,runId:run,projectId:f.main.id,status:'failed'}});
  assert.equal((await f.db.pool.query('SELECT id FROM mail_delivery WHERE user_id=$1',[f.member.id])).rowCount,0);
});

test('system usage webhooks and project run webhooks deliver only their allowed scope and payload',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const receiver=await webhookReceiver(t,r=>r.reply.writeHead(204).end());
  const path='/projects/'+f.main.id;
  const threshold={name:'Расход по организации',url:receiver.url,events:['automation.usage.threshold']};
  await response(await f.request(f.admin,path+'/webhooks','POST',threshold),400);
  await response(await f.request(f.admin,'/admin/webhooks','POST',threshold),201);
  await subscribe(f,receiver.url,{events:['automation.run.finished']});
  await response(await f.request(f.admin,'/admin/automation/limits','PUT',{monthlyLimit:1,version:0}),200);
  const rule=await response<{id:string}>(await f.request(f.admin,path+'/automation/rules','POST',{name:'Подтверждение',
    trigger:{kind:'events',events:['issue.created']},steps:[{kind:'comment',body:'Принято'}]}),201);
  await response(await f.request(f.member,f.list,'POST',{title:'Проверка вебхука'}),201);
  await until(()=>receiver.requests.some(r=>r.body.event==='automation.run.finished')&&
    receiver.requests.some(r=>r.body.event==='automation.usage.threshold')||undefined,'completion and usage webhooks');
  const run=receiver.requests.find(r=>r.body.event==='automation.run.finished')!.body.objects[0];
  assert.equal(run?.kind,'automation-run');
  assert.deepEqual(run,{kind:'automation-run',id:run.id,ruleId:rule.id,status:'success'});
  const levels=receiver.requests.find(r=>r.body.event==='automation.usage.threshold')!.body.objects;
  assert.deepEqual(levels.map(o=>o.kind==='automation-usage'&&o.threshold),[80,100]);
});

test('automation limit changes deliver only within their authorized site and project scopes',async t=>{
  withWebhookEnv(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const receiver=await webhookReceiver(t,r=>r.reply.writeHead(204).end());
  const path='/projects/'+f.main.id;
  const other=await f.project('DEPOT',f.outsider);
  const otherPath='/projects/'+other.id;
  const events=['automation.limits.changed'] as const;
  await response(await f.request(f.admin,'/admin/webhooks','POST',{
    name:'Лимиты организации',url:receiver.url+'/site',events,
  }),201);
  await subscribe(f,receiver.url+'/project',{events:[...events]});
  const {item:otherSubscription}=await response<{item:{id:string}}>(await f.request(f.outsider,otherPath+'/webhooks','POST',{
    name:'Лимиты соседнего склада',url:receiver.url+'/other',events,
  }),201);

  await response(await f.request(f.admin,'/admin/automation/limits','PUT',{monthlyLimit:236,version:0}),200);
  await response(await f.request(f.admin,path+'/automation/limits','PUT',{monthlyLimit:0,inherit:false,version:0}),200);
  await response(await f.request(f.admin,path+'/automation/limits','PUT',{monthlyLimit:null,inherit:false,version:1}),200);

  const objects=(url:string)=>receiver.requests.filter(r=>r.path===url && r.body.event===events[0]).map(r=>r.body.objects);
  await until(()=>objects('/site').length===3 && objects('/project').length===2 || undefined,'site and project limit notifications');
  const zero={kind:'automation-limits',projectId:f.main.id,monthlyLimit:0,inherit:false,version:1};
  const unlimited={...zero,monthlyLimit:null,version:2};
  // Settings deliveries have no issue stream. Their versions identify the order of updates.
  assert.deepEqual(new Set(objects('/site')),new Set([[{kind:'automation-limits',monthlyLimit:236,version:1}],[zero],[unlimited]]));
  assert.deepEqual(new Set(objects('/project')),new Set([[zero],[unlimited]]));
  assert.deepEqual(await deliveries(f,otherSubscription.id),[]);

  await f.db.pool.query("UPDATE permission_rules SET principals='{}' WHERE action='automation.manage'");
  await f.db.transaction(async tx=>{
    tx.publish({type:events[0],payload:{projectId:other.id,monthlyLimit:700,inherit:true,version:1}});
  });
  await until(async()=>(await deliveries(f,otherSubscription.id)).find(row=>row.status==='skipped'),'project delivery actor lost automation access');
  assert.deepEqual(objects('/other'),[]);
});
