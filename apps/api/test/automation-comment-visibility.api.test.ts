import assert from 'node:assert/strict';
import test from 'node:test';
import type {AutomationRule,AutomationRun,AutomationStep,CommentVisibility,DeliveredEvent,Issue,IssueComment,IssueOptions,Page} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {registerAutomationAction} from '../src/modules/automation/registry';
import {AutomationEvents} from '../src/modules/automation/triggers';
import {readableAutomationRuns} from '../src/modules/automation/visibility';
import {AutomationWorker} from '../src/modules/automation/worker';
import {issueFixture,response} from './issues-fixture';

async function fixture(t:Parameters<typeof issueFixture>[0]) {
  const f=await issueFixture(t);
  const events=f.app.get(AutomationEvents);
  const worker=f.app.get(AutomationWorker);
  events.onModuleDestroy();
  await worker.onModuleDestroy();
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Согласовать договор со складом'}),201);
  const rules='/projects/'+f.main.id+'/automation/rules';
  const comments='/issues/'+issue.key+'/comments';
  const create=(name:string,steps:AutomationStep[],type='issue.commented',allowRuleTrigger=false)=>f.request(f.admin,rules,'POST',{
    name,trigger:{kind:'events',events:[type]},steps,allowRuleTrigger,
  });
  const createRule=(name:string,visibility?:CommentVisibility)=>
    create(name,[{kind:'comment',body:'Проверено: {{comment.body}}',visibility}]);
  const enqueue=async(comment:IssueComment,type='issue.commented')=>{
    const {rows:[event]}=await f.db.pool.query<DeliveredEvent>(
      "SELECT id,type,payload FROM outbox_events WHERE type=$2 AND payload->>'commentId'=$1",[comment.id,type]);
    assert.ok(event);
    await events.enqueue(event);
    return event;
  };
  const post=async(visibility:CommentVisibility,body:string,author=f.admin)=>{
    const comment=await response<IssueComment>(await f.request(author,comments,'POST',{body,visibility}),201);
    const event=await enqueue(comment);
    return {comment,event};
  };
  const run=async(rule:AutomationRule,event:DeliveredEvent)=>{
    for (let n=0;n<40;n++) if (!await worker.tick()) break;
    return (await f.db.pool.query<{status:string;code:string|null}>(`SELECT status,code FROM automation_runs
      WHERE rule_id=$1 AND source=$2`,[rule.id,'event:'+event.id])).rows[0];
  };
  const replies=async(actor:typeof f.viewer)=>(await response<Page<IssueComment>>(await f.request(actor,comments),200))
    .items.filter(comment=>comment.body.startsWith('Проверено: '));
  return {...f,issue,comments,create,createRule,enqueue,post,run,replies};
}

test('automation inherits current and event comment restrictions across queued visibility changes',async t=>{
  const f=await fixture(t);
  const rule=await response<AutomationRule>(await f.createRule('Сверить заявку'),201);
  const publicAudience={type:'public'} as const;
  const internalAudience={type:'internal'} as const;
  for (const [before,after,body] of [
    [publicAudience,internalAudience,'Ставка за приёмку товара'],
    [internalAudience,publicAudience,'Ставка за разгрузку машины'],
  ] as const) {
    const {comment,event}=await f.post(before,body);
    await response(await f.request(f.admin,f.comments+'/'+comment.id,'PATCH',{visibility:after,body,version:comment.version}),200);
    assert.deepEqual(await f.run(rule,event),{status:'success',code:null});
    assert.deepEqual(await f.replies(f.viewer),[]);
    const visible=(await f.replies(f.member)).find(reply=>reply.body==='Проверено: '+body);
    assert.deepEqual(visible?.visibility,internalAudience);
  }
});

test('Project automation usage conceals private comment executions while site usage counts them',async t=>{
  const f=await fixture(t);
  const other=await f.user('Администратор проекта вне договорного отдела');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[f.main.id,other.id]);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {rows:[group]}=await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Договорной отдел') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group!.id,f.admin.id]);
  const rule=await response<AutomationRule>(await f.createRule('Ответ о сверке'),201);
  const project='/projects/'+f.main.id+'/automation/usage',site='/admin/automation/usage';
  async function usage(actor:typeof other,path:string) {
    const result=await f.request(actor,path);
    assert.equal(result.status,200);
    return result.text();
  }
  const before=await usage(other,project);
  const total=JSON.parse(await usage(f.admin,site)).executions;
  const restricted=await f.post({type:'group',id:group!.id},'Внутренняя цена договора');
  assert.deepEqual(await f.run(rule,restricted.event),{status:'success',code:null});
  await response(await f.request(other,f.comments+'/'+restricted.comment.id),404);
  assert.equal(JSON.parse(await usage(f.admin,site)).executions,total+1);
  assert.equal(await usage(other,project),before);
  await f.db.pool.query("DELETE FROM automation_runs WHERE source=$1",['event:'+restricted.event.id]);
  assert.equal(await usage(other,project),before);
  const open=await f.post({type:'public'},'Склад готов к приёмке');
  assert.deepEqual(await f.run(rule,open.event),{status:'success',code:null});
  assert.equal(JSON.parse(await usage(other,project)).executions,JSON.parse(before).executions+1);
});

test('Project automation usage reports exhaustion at the cap without counting private runs',async t=>{
  const f=await fixture(t);
  const other=await f.user('Администратор проекта вне договорного отдела');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[f.main.id,other.id]);
  const {rows:[group]}=await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Договорной отдел') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group!.id,f.admin.id]);
  const rule=await response<AutomationRule>(await f.createRule('Ответ о сверке'),201);
  const project='/projects/'+f.main.id+'/automation';
  type Usage={executions:number;monthlyLimit:number|null;limitExhausted:boolean};
  const configure=(monthlyLimit:number|null,version:number)=>f.request(other,project+'/limits','PUT',{
    monthlyLimit,version,inherit:false,
  }).then(result=>response<Usage>(result,200));
  const usage=(reader:typeof other)=>f.request(reader,project+'/usage').then(result=>response<Usage>(result,200));
  const initial=await configure(2,0);
  const audience={type:'group',id:group!.id} as const;
  const first=await f.post(audience,'Внутренняя цена договора');
  assert.deepEqual(await f.run(rule,first.event),{status:'success',code:null});
  assert.deepEqual(await usage(other),initial);
  const second=await f.post(audience,'Внутренняя стоимость разгрузки');
  assert.deepEqual(await f.run(rule,second.event),{status:'success',code:null});
  await response(await f.request(other,f.comments+'/'+second.comment.id),404);
  const blocked=await f.post({type:'public'},'Склад готов к разгрузке');
  assert.deepEqual(await f.run(rule,blocked.event),{status:'limited',code:'AUTOMATION_LIMIT'});
  await response(await f.request(f.viewer,project+'/usage'),403);
  await response(await f.request(other,'/projects/broken/automation/usage'),400);
  for (const reader of [other,f.admin]) assert.deepEqual(await usage(reader),{...initial,limitExhausted:true});
  assert.equal(initial.executions,0);
  assert.equal(initial.limitExhausted,false);
  assert.equal((await configure(null,1)).limitExhausted,false);
  const open=await f.post({type:'public'},'Поставка согласована');
  assert.deepEqual(await f.run(rule,open.event),{status:'success',code:null});
  assert.equal((await usage(other)).executions,1);
});

test('Automation selecting the last comment skips comments outside the rule audience',async t=>{
  const f=await fixture(t);
  const other=await f.user('Администратор без доступа к ценам');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[f.main.id,other.id]);
  const {rows:[group]}=await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Расчёт цен') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group!.id,f.admin.id]);
  const {comment:open}=await f.post({type:'public'},'Подтвердите время поставки');
  const {comment:closed}=await f.post({type:'group',id:group!.id},'Внутренняя цена договора');
  const rule=await response<AutomationRule>(await f.request(other,'/projects/'+f.main.id+'/automation/rules','POST',{
    name:'Уточнить последний комментарий',trigger:{kind:'manual'},steps:[
      {kind:'extension',name:'automation.edit-comment',config:{commentId:'last',body:'Время поставки подтверждено'}},
    ],
  }),201);
  const run=await response<{id:string}>(await f.request(other,'/issues/'+f.issue.key+'/automation/rules/'+rule.id+'/run','POST',{inputs:{}}),202);
  while (await f.app.get(AutomationWorker).tick()) { /* drain the fixture queue */ }
  const {rows:[status]}=await f.db.pool.query('SELECT status,code FROM automation_runs WHERE id=$1',[run.id]);
  assert.deepEqual(status,{status:'success',code:null});
  const read=(id:string)=>f.request(f.admin,f.comments+'/'+id).then(result=>response<IssueComment>(result,200));
  assert.equal((await read(open.id)).body,'Время поставки подтверждено');
  assert.equal((await read(closed.id)).body,closed.body);
});

test('Comment automation applies the source audience to every step, including nested and external actions',async t=>{
  const f=await fixture(t);
  const options=await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const nextStatus=options.statuses.find(status=>status.id!==f.issue.statusId)!.id;
  const sent:string[]=[];
  t.after(registerAutomationAction('test.destination',async (_context,config)=>{ sent.push(config.text!); },undefined,f.db));
  const condition={kind:'smart',left:'{{issue.title.replace(issue.title, comment.author.name)}}',
    operator:'equals',right:'{{initiator.displayName}}'} as const;
  const safeCondition={kind:'field',field:'summary',operator:'equals',value:f.issue.title} as const;
  const reply={kind:'comment',body:'Проверено: {{comment.body}}'} as const;
  const cases:Record<string,{steps:AutomationStep[];restricted:'success'|'failed'}>={
    reply:{steps:[reply],restricted:'success'},
    edit:{steps:[{kind:'edit',fields:{description:'Итог: {{comment.body}}'}}],restricted:'failed'},
    create:{steps:[{kind:'create',subtask:false,fields:{title:'Разобрать: {{comment.author.name}} / {{comment.body}}'}}],restricted:'failed'},
    assign:{steps:[{kind:'assign',mode:'fixed',users:[f.member.id]}],restricted:'failed'},
    transition:{steps:[{kind:'transition',statusId:nextStatus}],restricted:'failed'},
    extension:{steps:[{kind:'extension',name:'test.destination',config:{text:'{{comment.asJsonString}}'}}],restricted:'failed'},
    condition:{steps:[{kind:'condition',condition},reply],restricted:'failed'},
    if:{steps:[{kind:'if',condition},{...reply,parent:0},{...reply,parent:0,lane:'else'}],restricted:'failed'},
    lookup:{steps:[{kind:'lookupIssues',query:'key = '+f.issue.key},{kind:'comment',body:'Проверено: {{lookupIssues.first.key}}'}],restricted:'success'},
    branch:{steps:[{kind:'branch',relation:'tql',query:'key = '+f.issue.key},{kind:'if',condition:safeCondition,parent:0},
      {...reply,parent:1}],restricted:'success'},
    nested:{steps:[{kind:'if',condition:safeCondition},{kind:'branch',relation:'tql',query:'key = '+f.issue.key,parent:0},
      {kind:'edit',fields:{description:'Итог вложенного правила'},parent:1}],restricted:'failed'},
  };
  const rules=new Map<string,AutomationRule>();
  for (const [name,{steps}] of Object.entries(cases)) rules.set(name,await response<AutomationRule>(await f.create(name,steps),201));
  const secret='Закрытая ставка подрядчика 4810';
  const {event:restricted}=await f.post({type:'internal'},secret,f.member);
  const observed:Record<string,unknown>={};
  for (const [name,rule] of rules) observed[name]=await f.run(rule,restricted);
  assert.deepEqual(observed,Object.fromEntries(Object.entries(cases).map(([name,{restricted}])=>
    [name,{status:restricted,code:restricted==='failed'?'AUTOMATION_COMMENT_VISIBILITY':null}])));
  assert.deepEqual(sent,[]);
  for (const reader of [f.viewer,f.member,f.admin]) {
    const detail=await response<Issue>(await f.request(reader,'/issues/'+f.issue.key),200);
    assert.equal(detail.description,'');
    assert.equal(detail.assigneeId,null);
    assert.equal(detail.statusId,f.issue.statusId);
    assert.doesNotMatch(await (await f.request(reader,f.list)).text(),/подрядчика 4810/u);
    assert.equal((await f.replies(reader)).some(comment=>comment.body.includes(secret)),reader!==f.viewer);
  }
  const journal=await response<Page<AutomationRun>>(await f.request(f.admin,'/projects/'+f.main.id+'/automation/runs'),200);
  assert.ok(journal.items.some(run=>run.code==='AUTOMATION_COMMENT_VISIBILITY'));
  assert.doesNotMatch(JSON.stringify(journal),/подрядчика 4810/u);
  const {event:open}=await f.post({type:'public'},'График приёмки утверждён',f.member);
  for (const [name,rule] of rules) assert.deepEqual(await f.run(rule,open),{status:'success',code:null},name);
  assert.equal(sent.length,1);
  assert.match(sent[0]!,/График приёмки утверждён/u);
  for (const reader of [f.viewer,f.member,f.admin]) {
    const detail=await response<Issue>(await f.request(reader,'/issues/'+f.issue.key),200);
    assert.equal(detail.assigneeId,f.member.id);
    assert.equal(detail.statusId,nextStatus);
    assert.match(await (await f.request(reader,f.list)).text(),/Разобрать: .*График приёмки утверждён/u);
    assert.ok((await f.replies(reader)).some(comment=>comment.body==='Проверено: График приёмки утверждён'));
  }
});

test('Closing, editing and deleting a triggering comment cannot publish even a fixed action',async t=>{
  const f=await fixture(t);
  const steps=[{kind:'edit',fields:{description:'Подтверждена проверка внутренней записи'}}] satisfies AutomationStep[];
  const add=await response<AutomationRule>(await f.create('Добавление',steps),201);
  const edit=await response<AutomationRule>(await f.create('Правка',steps,'issue.comment.edited'),201);
  const remove=await response<AutomationRule>(await f.create('Удаление',steps,'issue.comment.deleted'),201);
  const {comment,event}=await f.post({type:'public'},'Сменить смену разгрузки',f.member);
  const edited=await response<IssueComment>(await f.request(f.member,f.comments+'/'+comment.id,'PATCH',{
    version:comment.version,visibility:{type:'internal'},body:'Закрыть смену разгрузки',
  }),200);
  const editEvent=await f.enqueue(edited,'issue.comment.edited');
  const blocked={status:'failed',code:'AUTOMATION_COMMENT_VISIBILITY'};
  assert.deepEqual(await f.run(add,event),blocked);
  assert.deepEqual(await f.run(edit,editEvent),blocked);
  await response(await f.request(f.member,f.comments+'/'+comment.id,'DELETE'),204);
  assert.deepEqual(await f.run(remove,await f.enqueue(edited,'issue.comment.deleted')),blocked);
  assert.equal((await response<Issue>(await f.request(f.viewer,'/issues/'+f.issue.key),200)).description,'');
});

test('A rule completion keeps its observed comment audience when the source becomes public again',async t=>{
  const f=await fixture(t);
  const first=await response<AutomationRule>(await f.createRule('Ответ на сверку'),201);
  const chained=await response<AutomationRule>(await f.create('Обновить описание по итогам',[
    {kind:'edit',fields:{description:'Сверка завершена'}},
  ],'automation.run.finished',true),201);
  const {comment,event}=await f.post({type:'public'},'Переучёт мест на складе',f.member);
  const edited=await response<IssueComment>(await f.request(f.member,f.comments+'/'+comment.id,'PATCH',{
    version:comment.version,visibility:{type:'internal'},body:'Закрытые сведения о переучёте',
  }),200);
  assert.deepEqual(await f.run(first,event),{status:'success',code:null});
  const {rows:[finished]}=await f.db.pool.query<DeliveredEvent & {run_id:string}>(
    "SELECT id,type,payload,payload->>'runId' AS run_id FROM outbox_events WHERE type='automation.run.finished' AND payload->>'ruleId'=$1",
    [first.id]);
  assert.ok(finished);
  await response(await f.request(f.member,f.comments+'/'+comment.id,'PATCH',{
    version:edited.version,visibility:{type:'public'},body:'Переучёт мест на складе',
  }),200);
  const viewer={id:f.viewer.id,sysadmin:false,sessionId:''};
  assert.deepEqual(await readableAutomationRuns(f.app.get(AccessService),f.db.pool,viewer,[finished.run_id]),[]);
  await f.app.get(AutomationEvents).enqueue(finished);
  assert.equal(await f.run(chained,finished),undefined);
  assert.equal((await response<Issue>(await f.request(f.viewer,'/issues/'+f.issue.key),200)).description,'');
  const {event:open}=await f.post({type:'public'},'Открытая сверка завершена');
  assert.deepEqual(await f.run(first,open),{status:'success',code:null});
  const {rows:[openRun]}=await f.db.pool.query<DeliveredEvent>(
    "SELECT id,type,payload FROM outbox_events WHERE type='automation.run.finished' AND payload->>'ruleId'=$1 AND id<>$2",
    [first.id,finished.id]);
  assert.ok(openRun);
  await f.app.get(AutomationEvents).enqueue(openRun);
  assert.deepEqual(await f.run(chained,openRun),{status:'success',code:null});
});

test('automation comment configuration allows narrowing but rejects publishing a private trigger',async t=>{
  const f=await fixture(t);
  await response(await f.createRule('Ошибочная группа',{type:'group',id:'не-идентификатор'}),400);
  const publicRule=await response<AutomationRule>(await f.createRule('Публичное подтверждение',{type:'public'}),201);
  const {event:publicEvent}=await f.post({type:'public'},'Поставка прибыла');
  assert.deepEqual(await f.run(publicRule,publicEvent),{status:'success',code:null});
  assert.equal((await f.replies(f.viewer)).length,1);
  const {event:privateEvent}=await f.post({type:'internal'},'Закрытая ставка подрядчика');
  assert.deepEqual(await f.run(publicRule,privateEvent),{status:'failed',code:'AUTOMATION_COMMENT_VISIBILITY'});
  assert.equal((await f.replies(f.admin)).length,1);
  const adminAudience={type:'role',id:'admin'} as const;
  const adminRule=await response<AutomationRule>(await f.createRule('Подтверждение администратора',adminAudience),201);
  const {event}=await f.post({type:'internal'},'Контроль договора');
  assert.deepEqual(await f.run(publicRule,event),{status:'failed',code:'AUTOMATION_COMMENT_VISIBILITY'});
  assert.deepEqual(await f.run(adminRule,event),{status:'success',code:null});
  assert.equal((await f.replies(f.member)).length,1);
  assert.deepEqual((await f.replies(f.admin)).find(reply=>reply.body==='Проверено: Контроль договора')?.visibility,adminAudience);
});

test('The journal explains a restricted comment skipped by the rule actor only to eligible readers',async t=>{
  const f=await fixture(t);
  const rule=await response<AutomationRule>(await f.createRule('Ответ о сверке'),201);
  await f.db.pool.query('UPDATE automation_rules SET actor_id=$2 WHERE id=$1',[rule.id,f.viewer.id]);
  const secret='Закрытая ставка за разгрузку 4810';
  const {event}=await f.post({type:'internal'},secret,f.member);
  assert.deepEqual(await f.run(rule,event),{status:'skipped',code:'AUTOMATION_COMMENT_UNAVAILABLE'});
  const journal=await response<Page<AutomationRun>>(await f.request(f.admin,'/projects/'+f.main.id+'/automation/runs'),200);
  const [entry]=journal.items.filter(item=>item.ruleId===rule.id);
  assert.equal(entry?.code,'AUTOMATION_COMMENT_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(journal),/разгрузку 4810/u);
  const viewer={id:f.viewer.id,sysadmin:false,sessionId:''};
  assert.deepEqual(await readableAutomationRuns(f.app.get(AccessService),f.db.pool,viewer,[entry!.id]),[]);
  assert.deepEqual(await f.replies(f.admin),[]);

  const {comment,event:queued}=await f.post({type:'public'},'Смену перенесли на пятницу',f.member);
  const edited=await response<IssueComment>(await f.request(f.member,f.comments+'/'+comment.id,'PATCH',{
    version:comment.version,visibility:{type:'internal'},body:secret,
  }),200);
  assert.deepEqual(await f.run(rule,queued),{status:'skipped',code:'AUTOMATION_COMMENT_UNAVAILABLE'});
  const {rows:[processed]}=await f.db.pool.query<{id:string}>('SELECT id FROM automation_runs WHERE source=$1',['event:'+queued.id]);
  assert.ok(processed);
  await response(await f.request(f.member,f.comments+'/'+comment.id,'PATCH',{
    version:edited.version,visibility:{type:'public'},body:comment.body,
  }),200);
  assert.deepEqual(await readableAutomationRuns(f.app.get(AccessService),f.db.pool,viewer,[processed.id]),[]);
  assert.deepEqual(await f.replies(f.admin),[]);
});
