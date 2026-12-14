import {automationTriggerSchema,webhookEventSchema,type IssueComment} from '@taskcup/shared';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {Client} from 'pg';
import {AutomationEvents,registerAutomationTrigger} from '../src/modules/automation/triggers';
import {Issues} from '../src/modules/issues';
import {AutomationNotices} from '../src/modules/automation/notices';
import {AutomationWorker} from '../src/modules/automation/worker';
import {parseAutomationCron} from '../src/modules/automation/cron';
import {issueFixture, response} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
async function rule(f:Fixture,name:string,trigger:unknown,project=f.main.id) {
  const {rows:[row]}=await f.db.pool.query<{id:string}>(`INSERT INTO automation_rules(name,actor_id,owner_id,
    project_id,project_ids,enabled,notify_on_error,trigger,steps)
    VALUES($1,$2,$2,$3,ARRAY[$3]::uuid[],true,false,$4,$5) RETURNING id`,[name,f.admin.id,project,
    JSON.stringify(trigger),JSON.stringify([{kind:'condition',condition:{kind:'field',field:'title',operator:'empty',value:''}}])]);
  return row!.id;
}
async function until(check:()=>Promise<boolean>) {
  // A concurrent writer can hold the cluster-wide outbox horizon until its transaction deadline.
  const deadline=Date.now()+20_000;
  while (Date.now()<deadline) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail('Expected automation to enqueue the matching run');
}

test('unrelated administrator events do not require individual automation lookups or agent claims',async t=>{
  const f=await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  const matching=await rule(f,'Принять накладную',{kind:'events',events:['issue.created']});
  const claims={automation:0,agent:0};
  let triggerQueries=0;
  const query=Client.prototype.query;
  Client.prototype.query=function(this:Client,...args:unknown[]) {
    const [sql,values]=args;
    if (typeof sql==='string') {
      if (sql.includes('origin.parent_depth') && sql.includes('FROM outbox_events')) triggerQueries++;
      if (sql.includes('INSERT INTO outbox_claims') && Array.isArray(values)) {
        if (values[0]==='automation.triggers') claims.automation++;
        if (values[0]==='ai-agents.finish') claims.agent++;
      }
    }
    return Reflect.apply(query,this,args);
  } as typeof query;
  t.after(()=>{Client.prototype.query=query;});
  await f.db.transaction(async tx=>{
    for (let index=0;index<355;index++) {
      tx.publish({type:'access-requests.invited',payload:{count:1}});
      tx.publish({type:'permissions.changed',payload:{projectId:f.main.id}});
    }
    tx.publish({type:'ai.job.finished',payload:{id:randomUUID(),feature:'agent',success:true}});
  });
  const issue=await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Сверка складской ведомости'}),201);
  await until(async()=>!!(await f.db.pool.query(`SELECT FROM automation_runs WHERE rule_id=$1 AND issue_id=$2`,[matching,issue.id])).rowCount);
  await until(async()=> (await f.db.pool.query(`SELECT FROM outbox_consumers
    WHERE consumer='ai-agents.finish' AND position>=(SELECT max(position) FROM outbox_events WHERE type='ai.job.finished')`)).rowCount===1);
  t.diagnostic(JSON.stringify({triggerQueries,claims}));
  assert.ok(triggerQueries<=3,`automation did ${triggerQueries} individual lookups`);
  assert.ok(claims.automation<=14,`automation took ${claims.automation} claims for 710 unrelated events`);
  assert.equal(claims.agent,1,'agent should only claim the completion event');
});

test('manual trigger validates required typed inputs, enforces issue and project scope, and enqueues as initiator',async t=>{
  const f=await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  const issue=await response<{key:string;id:string}>(await f.request(f.admin,f.list,'POST',{title:'Возврат поставщику'}),201);
  const path='/issues/'+issue.key+'/automation/rules';
  const fields=[{key:'reason',label:'Причина',type:'text',required:true},{key:'estimate',label:'Оценка',type:'number',required:false}];
  const id=await rule(f,'Ручная проверка',{kind:'manual',inputs:fields});
  await rule(f,'Другой проект',{kind:'manual',inputs:[]},(await f.project('OTHER')).id);
  const page=await response<{items:unknown[]}>(await f.request(f.member,path),200);
  assert.deepEqual(page.items,[{id,name:'Ручная проверка',inputs:fields}]);
  const run=path+'/'+id+'/run';
  for (const inputs of [{},{reason:' '},{reason:true},{reason:'нет документов',estimate:'2'},{reason:'нет документов',extra:10}])
    assert.equal((await f.request(f.member,run,'POST',{inputs})).status,400);
  assert.equal((await f.request(f.outsider,path)).status,404);
  assert.equal((await f.request(f.viewer,run,'POST',{inputs:{reason:'возврат'}})).status,403);
  assert.equal((await f.request(f.admin,path+'/'+randomUUID()+'/run','POST',{})).status,404);
  const inputs={reason:'Две детали отсутствуют',estimate:0};
  const accepted=await response<{id:string}>(await f.request(f.member,run,'POST',{inputs}),202);
  const {rows}=await f.db.pool.query('SELECT initiator_id,context FROM automation_runs WHERE id=$1',[accepted.id]);
  assert.deepEqual(rows,[{initiator_id:f.member.id,context:{event:'manual',inputs}}]);
  await f.db.pool.query('UPDATE automation_rules SET enabled=false WHERE id=$1',[id]);
  assert.equal((await f.request(f.member,run,'POST',{inputs})).status,404);
});
test('durable triggers select exact event history, coalesce multiple matching triggers and ignore automation transactions',async t=>{
  const f=await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  const multi=await rule(f,'Несколько событий',{kind:'events',events:['issue.created','issue.updated','issue.assigned','issue.field.changed'],fields:['title']});
  const field=await rule(f,'Только название',{kind:'events',events:['issue.field.changed'],fields:['title']});
  const assigned=await rule(f,'Назначение',{kind:'events',events:['issue.assigned']});
  const issue=await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Прежнее название'}),201);
  const path='/issues/'+issue.key;
  await response(await f.request(f.admin,path,'PATCH',{title:'Другое название',assigneeId:f.member.id}),200);
  await response(await f.request(f.admin,path,'PATCH',{title:'Последнее название'}),200);
  const replay=(await f.db.pool.query(`SELECT id,type,payload FROM outbox_events WHERE type='issue.updated'
    AND payload->>'issueId'=$1 ORDER BY position LIMIT 1`,[issue.id])).rows[0];
  await f.app.get(AutomationEvents).enqueue(replay);
  await until(async()=>Number((await f.db.pool.query('SELECT count(*) FROM automation_runs WHERE rule_id=$1',[multi])).rows[0].count)===3);
  const rows=(await f.db.pool.query(`SELECT rule_id,context FROM automation_runs WHERE rule_id=ANY($1)
    ORDER BY created_at,id`,[[field,assigned]])).rows;
  assert.equal(rows.filter(r=>r.rule_id===assigned).length,1);
  const changes=await f.db.transaction(async ({client})=>{
    const result:unknown[]=[];
    for (const row of rows.filter(r=>r.rule_id===field)) {
      const view=await f.app.get(AutomationEvents).context({id:f.admin.id,sysadmin:false,sessionId:''},issue.id,
        row.context,f.admin.id,client);
      result.push((view!.changelog as Record<string,unknown>).title);
    }
    return result;
  });
  assert.deepEqual(changes,[{from:'Прежнее название',to:'Другое название'},{from:'Другое название',to:'Последнее название'}]);
  await f.db.transaction(async tx=>{
    await tx.client.query("INSERT INTO automation_runs(rule_id,rule_version,source,status,writer_xid) VALUES($1,1,'loop','success',pg_current_xact_id())",[multi]);
    tx.publish({type:'issue.updated',payload:{projectId:f.main.id,issueId:issue.id,actorId:f.admin.id,fields:['title']}});
  });
  // An independently written marker traverses the same ordered durable subscriber after the suppressed event.
  await response(await f.request(f.admin,path,'PATCH',{title:'Ещё один релиз'}),200);
  await until(async()=>Number((await f.db.pool.query('SELECT count(*) FROM automation_runs WHERE rule_id=$1',[field])).rows[0].count)>=3);
  assert.equal((await f.db.pool.query("SELECT 1 FROM automation_runs WHERE rule_id=$1 AND source<>'loop'",[multi])).rowCount,4);
});
test('UTC scheduled TQL enrolls only issues matching in scope and does not duplicate the same minute',async t=>{
  const f=await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  const issue=await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Срочная отгрузка'}),201);
  await response(await f.request(f.admin,f.list,'POST',{title:'Другая отгрузка'}),201);
  const other=await f.project('OTHER');
  await response(await f.request(f.admin,'/projects/'+other.id+'/issues','POST',{title:'Срочная отгрузка'}),201);
  const id=await rule(f,'Утренний список',{kind:'scheduled',cron:'*/5 * * * *',tql:'summary = "Срочная отгрузка"'});
  await f.db.pool.query("UPDATE automation_rules SET scheduled_minute=NULL,activated_at=now()-interval '5 minutes' WHERE id=$1",[id]);
  await until(async()=>!!(await f.db.pool.query('SELECT 1 FROM automation_runs WHERE rule_id=$1',[id])).rowCount);
  const {rows}=await f.db.pool.query('SELECT issue_id,source FROM automation_runs WHERE rule_id=$1',[id]);
  assert.deepEqual(rows.map(r=>r.issue_id),[issue.id]);
  await f.db.pool.query('UPDATE automation_rules SET scheduled_minute=NULL WHERE id=$1',[id]);
  await until(async()=>!!(await f.db.pool.query('SELECT 1 FROM automation_rules WHERE id=$1 AND scheduled_minute IS NOT NULL',[id])).rowCount);
  assert.equal((await f.db.pool.query('SELECT 1 FROM automation_runs WHERE rule_id=$1 AND source=$2',[id,rows[0].source])).rowCount,1);
});
test('UTC five-field cron supports leap days and calendar weekdays and rejects invalid fields',()=>{
  const next=(cron:string,at:string)=>parseAutomationCron(cron)(new Date(at))?.toISOString();
  assert.equal(next('0/15 9-22 * * MON-FRI','2026-11-27T22:45:00Z'),'2026-11-30T09:00:00.000Z');
  assert.equal(next('0 7 29 FEB *','2025-01-01Z'),'2028-02-29T07:00:00.000Z');
  assert.equal(next('30 8 LW * ?','2026-01-01Z'),'2026-01-30T08:30:00.000Z');
  assert.equal(next('0 8 ? * MON#2','2026-01-01Z'),'2026-01-12T08:00:00.000Z');
  for (const cron of ['60 * * * *','*/0 * * * *','* 9-8 * * *','* * 32 * *','* * * Foo *','','* * * * 1/NaN'])
    assert.throws(()=>parseAutomationCron(cron));
});
test('transaction-scoped status filters, comments and links, deleted and moved work items enroll their exact rule once',async t=>{
  const f=await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  const item=await response<{id:string;key:string;statusId:string}>(await f.request(f.admin,f.list,'POST',{title:'Проверить маршрут'}),201);
  const peer=await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Связанная отгрузка'}),201);
  const path='/issues/'+item.key;
  const transitions=await response<{id:string}[]|{items:{id:string}[]}>(await f.request(f.admin,path+'/transitions'),200);
  const choices=Array.isArray(transitions)?transitions:transitions.items;
  const next=choices.find(row=>row.id!==item.statusId)!;
  const status=await rule(f,'Из начального в следующий',{kind:'events',events:['issue.transitioned'],from:item.statusId,to:next.id});
  const reverse=await rule(f,'Обратный переход',{kind:'events',events:['issue.transitioned'],from:next.id,to:item.statusId});
  const events=['issue.commented','issue.comment.edited','issue.link.added','issue.link.deleted','issue.moved','issue.deleted'];
  const ids=await Promise.all(events.map(name=>rule(f,name,{kind:'events',events:[name]})));
  await response(await f.request(f.admin,path,'PATCH',{statusId:next.id}),200);
  const comment=await response<IssueComment>(await f.request(f.admin,path+'/comments','POST',{body:'Проверка складского остатка'}),201);
  await response(await f.request(f.admin,path+'/comments/'+comment.id,'PATCH',{body:'Проверка завершена',version:comment.version}),200);
  const link=await response<{id:string}>(await f.request(f.admin,path+'/links','POST',{type:'relates',targetKey:peer.key}),201);
  await response(await f.request(f.admin,path+'/links/'+link.id,'DELETE'),204);
  await f.db.transaction(async tx=>{
    // Earlier link events can omit their peer. The following move is the ordered delivery marker.
    tx.publish({type:'issue.link.added',payload:{issueId:item.id,projectId:f.main.id,actorId:f.admin.id}});
    tx.publish({type:'issue.moved',payload:{issueId:item.id,projectId:f.main.id,actorId:f.admin.id}});
  });
  await until(async()=>!!(await f.db.pool.query('SELECT FROM automation_runs WHERE rule_id=$1',[ids[4]])).rowCount);
  await response(await f.request(f.admin,path,'DELETE'),204);
  await until(async()=>!!(await f.db.pool.query('SELECT FROM automation_runs WHERE rule_id=$1',[ids.at(-1)])).rowCount);
  const rows=(await f.db.pool.query<{rule_id:string}>('SELECT rule_id FROM automation_runs WHERE issue_id=$1',[item.id])).rows;
  assert.deepEqual(rows.map(r=>r.rule_id).sort(),[...ids,status].sort());
  assert.equal((await f.db.pool.query('SELECT FROM automation_runs WHERE rule_id=$1',[reverse])).rowCount,0);
});
test('manual and scheduled work recheck revoked admission, changed membership and TQL before actions',async t=>{
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  const issue=await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Принять груз'}),201);
  const manual=await rule(f,'Подтвердить',{kind:'manual',inputs:[]});
  const url='/issues/'+issue.key+'/automation/rules/'+manual+'/run';
  const token=await response<{id:string;secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Сканер на складе',scopes:['write'],
  }),201);
  const tokenRun=await response<{id:string}>(await fetch(f.base+url,{method:'POST',headers:{
    authorization:'Bearer '+token.secret,'content-type':'application/json'},body:'{}'}),202);
  await response(await f.request(f.member,'/profile/tokens/'+token.id,'DELETE'),204);
  await worker.tick();
  assert.deepEqual((await f.db.pool.query('SELECT status,code FROM automation_runs WHERE id=$1',[tokenRun.id])).rows,
    [{status:'skipped',code:'SOURCE_UNAVAILABLE'}]);
  const memberRun=await response<{id:string}>(await f.request(f.member,url,'POST',{}),202);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[f.main.id,f.member.id]);
  await worker.tick();
  const changed=await f.db.pool.query('SELECT status,code FROM automation_runs WHERE id=$1',[memberRun.id]);
  assert.deepEqual(changed.rows,[{status:'skipped',code:'SOURCE_UNAVAILABLE'}]);
  const schedule=await rule(f,'Принять только подходящие',{kind:'scheduled',cron:'0 3 * * *',tql:'summary = "Принять груз"'});
  await f.db.pool.query(`INSERT INTO automation_runs(rule_id,rule_version,source,project_id,issue_id,context)
    VALUES($1,1,'schedule:time',$2,$3,$4)`,[schedule,f.main.id,issue.id,{event:'scheduled',tql:'summary = "Принять груз"'}]);
  await response(await f.request(f.admin,'/issues/'+issue.key,'PATCH',{title:'Отменённая отгрузка'}),200);
  await worker.tick();
  assert.deepEqual((await f.db.pool.query('SELECT status,code FROM automation_runs WHERE rule_id=$1',[schedule])).rows,
    [{status:'skipped',code:'SOURCE_UNAVAILABLE'}]);
});
test('registered trigger deduplicates a replay and removing the trigger cancels queued work',async t=>{
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  const remove=registerAutomationTrigger('delivery.arrived','issue.created',ev=>ev.type==='issue.created'?
    {projectId:ev.payload.projectId,issueId:ev.payload.issueId,initiatorId:ev.payload.actorId??null}:null);
  t.after(remove);
  const id=await rule(f,'Проверка накладной',{kind:'extension',name:'delivery.arrived'});
  const issue=await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Запчасти для конвейера'}),201);
  await until(async()=>!!(await f.db.pool.query('SELECT FROM automation_runs WHERE rule_id=$1',[id])).rowCount);
  const source=(await f.db.pool.query(`SELECT id,payload,type FROM outbox_events WHERE type='issue.created'
    AND payload->>'issueId'=$1`,[issue.id])).rows[0];
  await f.app.get(AutomationEvents).enqueue(source);
  assert.equal((await f.db.pool.query('SELECT FROM automation_runs WHERE rule_id=$1',[id])).rowCount,1);
  remove();
  await worker.tick();
  assert.deepEqual((await f.db.pool.query('SELECT status,code FROM automation_runs WHERE rule_id=$1',[id])).rows,
    [{status:'skipped',code:'SOURCE_UNAVAILABLE'}]);
});
test('two changes to the same field in one transaction retain their separate smart changelogs',async t=>{
  const f=await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  const id=await rule(f,'Контроль заголовка',{kind:'events',events:['issue.field.changed'],fields:['title']});
  const issue=await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{title:'Новое поручение'}),201);
  const actor={id:f.admin.id,sysadmin:false,sessionId:''};
  await f.db.transaction(async()=>{
    await f.app.get(Issues).update(actor,issue.key,{title:'Черновой расчёт'});
    await f.app.get(Issues).update(actor,issue.key,{title:'Итоговый расчёт'});
  });
  await until(async()=>Number((await f.db.pool.query('SELECT count(*) FROM automation_runs WHERE rule_id=$1',[id])).rows[0].count)===2);
  const pairs=await f.db.transaction(async({client})=>{
    const {rows}=await client.query('SELECT context FROM automation_runs WHERE rule_id=$1 ORDER BY created_at,id',[id]);
    const pairs=[];
    for (const row of rows) {
      const rendered=await f.app.get(AutomationEvents).context(actor,issue.id,row.context,actor.id,client);
      pairs.push((rendered?.changelog as Record<string,unknown>)?.title);
    }
    return pairs;
  });
  assert.deepEqual(pairs,[{from:'Новое поручение',to:'Черновой расчёт'},{from:'Черновой расчёт',to:'Итоговый расчёт'}]);
});
test('disabled event actor cannot disclose a new restricted issue through a run or a message to the rule owner',async t=>{
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,f.outsider.id]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.admin.id]);
  const item=await response<{id:string;key:string}>(await f.request(f.outsider,f.list,'POST',{title:'Проверка контрагента'}),201);
  await f.db.pool.query(`WITH clearance AS (
    INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Закупки',ARRAY['user:'||$2]) RETURNING id)
    UPDATE issues SET security_level_id=(SELECT id FROM clearance) WHERE id=$3`,[f.main.id,f.outsider.id,item.id]);
  assert.equal((await f.request(f.admin,'/issues/'+item.key)).status,404);
  const id=await rule(f,'Следить за изменениями',{kind:'events',events:['issue.updated']});
  await f.db.pool.query('UPDATE automation_rules SET actor_id=$2,notify_on_error=true WHERE id=$1',[id,f.member.id]);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.member.id]);
  const marker=await rule(f,'Открытая поставка',{kind:'events',events:['issue.created']});
  await response(await f.request(f.outsider,'/issues/'+item.key,'PATCH',{title:'Согласование цены'}),200);
  await response(await f.request(f.admin,f.list,'POST',{title:'Поставка тары'}),201);
  await until(async()=>!!(await f.db.pool.query('SELECT FROM automation_runs WHERE rule_id=$1',[marker])).rowCount);
  while (await worker.tick()) { /* Flush all work admitted before the marker. */ }
  const failed=await f.db.pool.query(`SELECT id,type,payload FROM outbox_events WHERE type='automation.run.finished'
    AND payload->>'ruleId'=$1`,[id]);
  for (const event of failed.rows) await f.app.get(AutomationNotices).enqueue(event);
  const runs=await f.db.pool.query('SELECT FROM automation_runs WHERE rule_id=$1',[id]);
  const notices=await f.db.pool.query("SELECT FROM mail_delivery WHERE user_id=$1 AND notice_template='automation.failure'",[f.admin.id]);
  assert.deepEqual([runs.rowCount,notices.rowCount],[0,0]);
});

test('rules accept each public catalog event and recheck component visibility before running',async t=>{
  for (const event of webhookEventSchema.options) assert.equal(
    automationTriggerSchema.safeParse({kind:'events',events:[event]}).success,true,event);
  const f=await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  const id=await rule(f,'Изменился справочник',{kind:'events',events:['components.changed']});
  await f.db.pool.query('UPDATE automation_rules SET actor_id=$2 WHERE id=$1',[id,f.member.id]);
  await f.db.transaction(async tx=>{tx.publish({type:'components.changed',payload:{
    projectId:f.main.id,actorId:f.admin.id,operation:'settings'}});});
  await until(async()=>!!(await f.db.pool.query('SELECT FROM automation_runs WHERE rule_id=$1',[id])).rowCount);
  await f.db.pool.query(`UPDATE permission_rules SET principals=ARRAY['role:admin'] WHERE
    action='components.view' AND scheme_id=(SELECT permission_scheme_id FROM projects WHERE id=$1)`,[f.main.id]);
  await f.app.get(AutomationWorker).tick();
  assert.deepEqual((await f.db.pool.query('SELECT status,code FROM automation_runs WHERE rule_id=$1',[id])).rows,
    [{status:'skipped',code:'SOURCE_UNAVAILABLE'}]);
});

test('a system catalogue update is delivered once globally even when its payload mentions multiple projects',async t=>{
  const f=await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  const other=await f.project('DEPOT');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const trigger={kind:'events',events:['issue-config.catalogue.changed']};
  const projectRule=await rule(f,'Правило склада',trigger);
  const global=await rule(f,'Глобальные справочники',trigger);
  const denied=await rule(f,'Без права справочника',trigger);
  await f.db.pool.query('UPDATE automation_rules SET project_id=NULL,project_ids=NULL WHERE id=ANY($1::uuid[])',[[global,denied]]);
  await f.db.pool.query('UPDATE automation_rules SET owner_id=$2 WHERE id=$1',[denied,f.member.id]);
  const id=randomUUID();
  await f.db.transaction(async tx=>{tx.publish({type:'issue-config.catalogue.changed',payload:{
    actorId:f.admin.id,kind:'types',configurationId:id,operation:'updated',projectIds:[f.main.id,other.id]}});});
  const {rows:[event]}=await f.db.pool.query("SELECT id,type,payload FROM outbox_events WHERE payload->>'configurationId'=$1",[id]);
  await f.app.get(AutomationEvents).enqueue(event);
  await f.app.get(AutomationEvents).enqueue(event);
  const {rows}=await f.db.pool.query('SELECT rule_id,project_id FROM automation_runs WHERE rule_id=ANY($1::uuid[])',[[global,denied,projectRule]]);
  assert.deepEqual(rows,[{rule_id:global,project_id:null}]);
});

test('directory and access-request triggers admit only current readers and never enqueue hidden issue references',async t=>{
  const f=await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  const issue=await response<{id:string}>(await f.request(f.admin,f.list,'POST',{title:'Закрытая очередь заявок'}),201);
  await f.db.pool.query(`WITH level AS (
      INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Отдел приёмки',ARRAY['user:'||$2]) RETURNING id
    ) UPDATE issues SET security_level_id=(SELECT id FROM level) WHERE id=$3`,[f.main.id,f.admin.id,issue.id]);
  await f.db.pool.query(`UPDATE permission_rules SET principals=array_append(principals,'role:member')
    WHERE action='project.members.manage' AND scheme_id=(SELECT permission_scheme_id FROM projects WHERE id=$1)`,[f.main.id]);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const directory={kind:'events',events:['identity.account.changed']};
  const resolution={kind:'events',events:['access-requests.resolved']};
  const global=await rule(f,'Глобальное событие профиля',directory);
  const deniedDirectory=await rule(f,'Профиль без права чтения',directory);
  const resolutionGlobal=await rule(f,'Глобальное правило на проектное событие',resolution);
  const local=await rule(f,'Решение по заявке',resolution);
  const hidden=await rule(f,'Задача недоступна владельцу',resolution);
  await f.db.pool.query('UPDATE automation_rules SET owner_id=$2 WHERE id=ANY($1::uuid[])',[[deniedDirectory,hidden],f.member.id]);
  await f.db.pool.query('UPDATE automation_rules SET project_id=NULL,project_ids=NULL WHERE id=ANY($1::uuid[])',[[global,deniedDirectory,resolutionGlobal]]);
  const requestId=randomUUID();
  await f.db.transaction(async tx=>{
    tx.publish({type:'identity.account.changed',payload:{operation:'profile-updated',userId:f.outsider.id}});
    tx.publish({type:'access-requests.resolved',payload:{projectId:f.main.id,issueId:issue.id,requestId,operation:'approved'}});
  });
  const {rows:events}=await f.db.pool.query(`SELECT id,type,payload FROM outbox_events WHERE
    (type='identity.account.changed' AND payload->>'userId'=$1) OR (type='access-requests.resolved' AND payload->>'requestId'=$2)`,
    [f.outsider.id,requestId]);
  assert.equal(events.length,2);
  for (const event of events) await f.app.get(AutomationEvents).enqueue(event);
  const all=[global,deniedDirectory,resolutionGlobal,local,hidden];
  const {rows}=await f.db.pool.query<{rule_id:string}>('SELECT rule_id FROM automation_runs WHERE rule_id=ANY($1::uuid[])',[all]);
  assert.deepEqual(rows.map(r=>r.rule_id).sort(),[global,resolutionGlobal,local].sort());
});

test('shared scheme fanout runs global, project and overlapping multi-project rules once each',async t=>{
  const f=await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  const other=await f.project('DEPOT');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const trigger={kind:'events',events:['workflow.shared.changed']};
  const global=await rule(f,'Глобальные схемы',trigger);
  const projected=await rule(f,'Глобальная роль в одном проекте',trigger);
  const delegated=await f.user('Руководитель смены');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[f.main.id,delegated.id]);
  await f.db.pool.query('UPDATE automation_rules SET project_id=NULL,project_ids=NULL,actor_id=$2 WHERE id=$1',[projected,delegated.id]);
  const multi=await rule(f,'Оба склада',trigger);
  const left=await rule(f,'Первый склад',trigger);
  const right=await rule(f,'Второй склад',trigger,other.id);
  await f.db.pool.query('UPDATE automation_rules SET project_id=NULL,project_ids=NULL WHERE id=$1',[global]);
  await f.db.pool.query('UPDATE automation_rules SET project_id=NULL,project_ids=$2 WHERE id=$1',[multi,[other.id,f.main.id]]);
  const id=randomUUID();
  await f.db.transaction(async tx=>{tx.publish({type:'workflow.shared.changed',payload:{
    schemeId:id,operation:'published',projectIds:[other.id,f.main.id]}});});
  const {rows:[event]}=await f.db.pool.query("SELECT id,type,payload FROM outbox_events WHERE payload->>'schemeId'=$1",[id]);
  await f.app.get(AutomationEvents).enqueue(event);
  await f.app.get(AutomationEvents).enqueue(event);
  const {rows}=await f.db.pool.query<{rule_id:string;project_id:string|null}>(
    'SELECT rule_id,project_id FROM automation_runs WHERE rule_id=ANY($1::uuid[])',[[global,projected,multi,left,right]]);
  assert.deepEqual(rows.map(row=>row.rule_id).sort(),[global,projected,multi,left,right].sort());
  const projects=new Map(rows.map(row=>[row.rule_id,row.project_id]));
  assert.equal(projects.get(global),null);
  assert.equal(projects.get(projected),f.main.id);
  assert.equal(projects.get(left),f.main.id);
  assert.equal(projects.get(right),other.id);
  assert.ok([other.id,f.main.id].includes(projects.get(multi)!));
});

test('one bulk outbox event runs issue-created automation once for each work item', async t => {
  const f=await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  const ruleId=await rule(f,'Проверять новые поставки',{kind:'events',events:['issue.created']});
  const {items} = await response<{items:{id:string}[]}>(await f.request(
    f.admin,'/projects/'+f.main.id+'/issue-ops/bulk-create','POST',
    {titles:['Сверить реестр возвратов','Проверить рефрижератор']},
  ),201);
  const runs=async () => (await f.db.pool.query<{issue_id:string;source:string}>(
    'SELECT issue_id,source FROM automation_runs WHERE rule_id=$1',[ruleId],
  )).rows;
  await until(async () => (await runs()).length===items.length);
  const {rows:[batch]}=await f.db.pool.query(
    "SELECT id,type,payload FROM outbox_events WHERE type='issue-ops.bulk.created' AND payload->>'projectId'=$1",[f.main.id],
  );
  await f.app.get(AutomationEvents).enqueue(batch);
  assert.deepEqual((await runs()).map(r=>r.issue_id).sort(),items.map(i=>i.id).sort());
});
