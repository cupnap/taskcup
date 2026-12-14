import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import type {AutomationRule,FormAnswers,FormTemplate,Issue,IssueForm} from '@taskcup/shared';
import {AutomationEvents} from '../src/modules/automation/triggers';
import {AutomationWorker} from '../src/modules/automation/worker';
import {issueFixture,rejected,response} from './issues-fixture';

async function fixture(t:TestContext) {
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  const forms='/projects/'+f.main.id+'/forms';
  const projectRules='/projects/'+f.main.id+'/automation/rules';
  const options=await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.admin,f.options),200);
  const typeId=options.types.find(type=>!type.subtask)!.id;
  const issue=async (title:string)=>response<Issue>(await f.request(f.member,f.list,'POST',{title,typeId}),201);
  const template=async (name:string,extra:unknown[]=[])=>response<FormTemplate>(await f.request(f.admin,forms,'POST',{
    name,typeId,fields:[{id:randomUUID(),label:'Что нужно проверить',kind:'text',mapping:'title',required:true},...extra],
  }),201);
  const path=(item:Issue)=>'/issues/'+item.key+'/forms';
  const attach=async (item:Issue,form:FormTemplate)=>response<IssueForm>(await f.request(f.admin,path(item),'POST',{
    templateId:form.id,version:form.version,
  }),201);
  const submit=async (item:Issue,form:IssueForm,title:string,answers:FormAnswers={})=>response<IssueForm>(await f.request(f.admin,path(item)+'/'+form.id,'PATCH',{
    version:form.version,issueVersion:form.issueVersion,status:'submitted',answers:{[form.fields[0]!.id]:title,...answers},
  }),200);
  const rule=async (name:string,trigger:unknown,steps:unknown[])=>response<AutomationRule>(await f.request(f.admin,projectRules,'POST',{
    name,trigger,steps,notifyOnError:false,
  }),201);
  const run=async (item:Issue,rule:AutomationRule)=>response<{id:string}>(await f.request(f.member,
    '/issues/'+item.key+'/automation/rules/'+rule.id+'/run','POST',{}),202);
  const outcome=async (id:string)=>{
    await worker.tick();
    return (await f.db.pool.query('SELECT status,code FROM automation_runs WHERE id=$1',[id])).rows[0];
  };
  return {...f,worker,forms,projectRules,issue,template,path,attach,submit,rule,run,outcome};
}
const step=(name:string,config:Record<string,string>)=>({kind:'extension',name,config});
const noWrites=[{kind:'condition',condition:{kind:'field',field:'title',operator:'empty',value:''}}];

test('forms automation attaches with typed values, copies a response, and changes its status',async t=>{
  const f=await fixture(t);
  const form=await f.template('Контроль безопасности доставки');
  const field=form.fields[0]!.id;
  const attach=await f.rule('Добавить проверку',{kind:'manual'},[
    step('forms.attach',{templateId:form.id,answers:JSON.stringify({[field]:'Проверить пломбы у ворот'})}),
  ]);
  const source=await f.issue('Доставка к терминалу');
  const target=await f.issue('Замена транспорта');
  assert.deepEqual(await f.outcome((await f.run(source,attach)).id),{status:'success',code:null});
  const read=async (item:Issue)=>(await response<{items:IssueForm[]}>(await f.request(f.member,f.path(item)),200)).items;
  const [original]=await read(source);
  assert.equal(original?.status,'open');
  assert.equal(original?.answers[field],'Проверить пломбы у ворот');
  const copy=await f.rule('Копировать проверку',{kind:'manual'},[
    step('forms.copy',{sourceIssueKey:source.key,sourceFormId:original!.id}),
  ]);
  assert.deepEqual(await f.outcome((await f.run(target,copy)).id),{status:'success',code:null});
  const [copied]=await read(target);
  assert.notEqual(copied?.id,original?.id);
  assert.deepEqual(copied?.answers,original?.answers);
  const submit=await f.rule('Подтвердить проверку',{kind:'manual'},[
    step('forms.status',{formId:copied!.id,status:'submitted'}),
  ]);
  assert.deepEqual(await f.outcome((await f.run(target,submit)).id),{status:'success',code:null});
  assert.equal((await read(target))[0]?.status,'submitted');
  assert.equal((await read(source))[0]?.status,'open');

  const second=await f.template('Фотография места погрузки');
  const third=await f.template('Лист осмотра транспорта');
  const batch=await f.rule('Прикрепить два шаблона',{kind:'manual'},[
    step('forms.attach',{templateIds:[second.id,third.id].join(',')}),
  ]);
  assert.deepEqual(await f.outcome((await f.run(source,batch)).id),{status:'success',code:null});
  const selection=(await read(source)).filter(form=>[second.id,third.id].includes(form.templateId));
  assert.equal(selection.length,2);
  const copySelection=await f.rule('Копировать выбранные формы',{kind:'manual'},[
    step('forms.copy',{sourceIssueKey:source.key,sourceFormIds:selection.map(form=>form.id).join(',')}),
  ]);
  assert.deepEqual(await f.outcome((await f.run(target,copySelection)).id),{status:'success',code:null});
  assert.deepEqual(new Set((await read(target)).map(form=>form.templateId)),new Set([form.id,second.id,third.id]));

  await rejected(await f.request(f.admin,f.projectRules,'POST',{name:'Неверные параметры',trigger:{kind:'manual'},
    steps:[step('forms.status',{formId:'не идентификатор',status:'ночная смена'})]}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,f.projectRules,'POST',{name:'Повторяющийся шаблон',trigger:{kind:'manual'},
    steps:[step('forms.attach',{templateIds:[third.id,third.id].join(',')})]}),400,'INVALID_INPUT');
});

test('form automation triggers select templates, handle two submissions, and deduplicate durable replays',async t=>{
  const f=await fixture(t);
  const [check,photo]=[await f.template('Контроль упаковки'),await f.template('Фото пломбы')];
  const events=f.app.get(AutomationEvents);
  events.onModuleDestroy();
  const attached=await f.rule('Форма прикреплена',{kind:'events',events:['forms.attached']},noWrites);
  const submitted=await f.rule('Получены обе формы',{kind:'events',events:['forms.submitted'],formTemplateIds:[check.id,photo.id]},noWrites);
  const any=await f.rule('Любая отправка',{kind:'events',events:['forms.submitted']},noWrites);
  const reopened=await f.rule('Возврат на доработку',{kind:'events',events:['forms.reopened']},noWrites);
  const item=await f.issue('Согласовать выдачу посылки');
  const first=await f.attach(item,check);
  const second=await f.attach(item,photo);
  const sql='SELECT count(*)::int AS count FROM automation_runs WHERE rule_id=$1';
  const count=async (rule:AutomationRule)=>Number((await f.db.pool.query(sql,[rule.id])).rows[0].count);
  const doneFirst=await f.submit(item,first,'Упаковка целая');
  await rejected(await f.request(f.admin,f.path(item)+'/'+second.id,'PATCH',{
    version:second.version,issueVersion:second.issueVersion,status:'submitted',answers:{[second.fields[0]!.id]:'Фото получено'},
  }),409,'FORM_CONFLICT');
  const refreshed=await response<{items:IssueForm[]}>(await f.request(f.admin,f.path(item)),200);
  await f.submit(item,refreshed.items.find(form=>form.id===second.id)!,'Фото получено');
  await response(await f.request(f.admin,f.path(item)+'/'+first.id,'PATCH',{version:doneFirst.version,status:'open'}),200);
  const {rows}=await f.db.pool.query(`SELECT id,type,payload FROM outbox_events
    WHERE type IN ('forms.submitted','forms.attached','forms.reopened') AND payload->>'issueId'=$1 ORDER BY position`,[item.id]);
  assert.deepEqual(rows.map(row=>row.type),['forms.attached','forms.attached','forms.submitted','forms.submitted','forms.reopened']);
  for (const [i,event] of rows.entries()) {
    await events.enqueue(event);
    await events.enqueue(event);
    assert.equal(await count(submitted),i<3?0:1);
  }
  assert.equal(await count(any),2);
  assert.equal(await count(attached),2);
  assert.equal(await count(reopened),1);
});

test('form automation checks the owner and actor against hidden source issues and later admission changes',async t=>{
  const f=await fixture(t);
  const form=await f.template('Ревизия адресов');
  const source=await f.issue('Скрытые адреса доставки');
  const target=await f.issue('Передача полного маршрута');
  const {rows:[original]}=await f.db.pool.query<{id:string}>(`INSERT INTO issue_forms(issue_id,template_id,name,description,fields,status,lock_on_submit)
    VALUES($1,$2,$3,$4,$5,'open',false) RETURNING id`,[source.id,form.id,form.name,form.description,JSON.stringify(form.fields)]);
  const rule=await f.rule('Перенос данных',{kind:'manual'},[
    step('forms.copy',{sourceIssueKey:source.key,sourceFormId:original!.id}),
  ]);
  await f.db.pool.query('UPDATE automation_rules SET owner_id=$2 WHERE id=$1',[rule.id,f.member.id]);
  const expose=async()=>response<{items:IssueForm[]}>(await f.request(f.admin,f.path(target)),200);
  const run=await f.run(target,rule);
  await f.db.pool.query(`WITH clearance AS (
    INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Логистика',ARRAY['user:'||$2]) RETURNING id)
    UPDATE issues SET security_level_id=(SELECT id FROM clearance) WHERE id=$3`,[f.main.id,f.admin.id,source.id]);
  assert.equal((await f.outcome(run.id)).status,'failed');
  assert.equal((await expose()).items.length,0);
  await f.db.pool.query('UPDATE issues SET security_level_id=NULL WHERE id=$1',[source.id]);
  assert.equal((await f.outcome((await f.run(target,rule)).id)).status,'success');
  assert.equal((await expose()).items.length,1);
  const disabled=await f.run(target,rule);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.admin.id]);
  assert.equal((await f.outcome(disabled.id)).status,'failed');
  assert.equal((await f.db.pool.query('SELECT FROM issue_forms WHERE issue_id=$1',[target.id])).rowCount,1);
});


test('expressions for submitted fields recheck permissions and omit answers after the submission changes',async t=>{
  const f=await fixture(t);
  const events=f.app.get(AutomationEvents);
  events.onModuleDestroy();
  const template=await f.template('Допуск на склад');
  const field=template.fields[0]!.id;
  const trigger={kind:'events',events:['forms.submitted'],formTemplateIds:[template.id]};
  const note=[{kind:'comment',body:'Получено: {{forms.last.answers.'+field+'}}'}];
  const allowed=await f.rule('Записать значение формы',trigger,note);
  const denied=await f.rule('Недоступная форма',trigger,note);
  await f.db.pool.query('UPDATE automation_rules SET owner_id=$2 WHERE id=$1',[denied.id,f.member.id]);
  const issue=await f.issue('Проверить указанный склад');
  const open=await f.attach(issue,template);
  const first=await f.submit(issue,open,'Пропуск северного терминала');
  const pending=await f.db.pool.query(`SELECT id,type,payload FROM outbox_events WHERE type='forms.submitted'
    AND payload->>'issueId'=$1 ORDER BY position`,[issue.id]);
  await events.enqueue(pending.rows[0]);
  await f.db.pool.query(`UPDATE permission_extension_rules SET principals=ARRAY['role:admin'] WHERE action='forms.read'`);
  while (await f.worker.tick()) { /* work through queued runs */ }
  const planned=await f.db.pool.query('SELECT rule_id,status,code FROM automation_runs WHERE rule_id=ANY($1)',[[allowed.id,denied.id]]);
  assert.deepEqual(new Map(planned.rows.map(run=>[run.rule_id,[run.status,run.code]])),new Map([
    [allowed.id,['success',null]],[denied.id,['skipped','SOURCE_UNAVAILABLE']],
  ]));
  const read=async()=> (await f.db.pool.query<{body:string}>(
    'SELECT body FROM issue_comments WHERE issue_id=$1 ORDER BY created_at,id',[issue.id],
  )).rows.map(row=>row.body);
  assert.deepEqual(await read(),['Получено: Пропуск северного терминала']);

  const reopened=await response<IssueForm>(await f.request(f.admin,f.path(issue)+'/'+first.id,'PATCH',{version:first.version,status:'open'}),200);
  const second=await f.submit(issue,reopened,'Черновик допуска');
  const {rows:[stale]}=await f.db.pool.query(`SELECT id,type,payload FROM outbox_events WHERE type='forms.submitted'
    AND payload->>'issueId'=$1 ORDER BY position DESC LIMIT 1`,[issue.id]);
  const openedAgain=await response<IssueForm>(await f.request(f.admin,f.path(issue)+'/'+first.id,'PATCH',{version:second.version,status:'open'}),200);
  await f.submit(issue,openedAgain,'Пропуск южного терминала');
  await events.enqueue(stale);
  while (await f.worker.tick()) { /* work through stale runs */ }
  const notes=await read();
  assert.equal(notes.length,2);
  assert.doesNotMatch(notes[1]!,/южного терминала|Черновик допуска/);
});


test('submitted automation does not render data from a mapped custom field removed after enrollment',async t=>{
  const f=await fixture(t);
  const events=f.app.get(AutomationEvents);
  events.onModuleDestroy();
  const custom=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/custom-fields','POST',{
    name:'Закрытый номер договора',kind:'text',
  }),201);
  const field=randomUUID();
  const template=await f.template('Проверка договора',[{id:field,label:'Номер договора',kind:'text',mapping:{customFieldId:custom.id}}]);
  const rule=await f.rule('Проверить номер',{kind:'events',events:['forms.submitted']},[
    {kind:'comment',body:'Данные приняты. Номер: {{forms.last.answers.'+field+'}}'},
  ]);
  const issue=await f.issue('Проверить договор перевозчика');
  const open=await f.attach(issue,template);
  await f.submit(issue,open,'Договор подтверждён',{[field]:'Закрытый договор КД-3837'});
  const {rows:[event]}=await f.db.pool.query(`SELECT id,type,payload FROM outbox_events WHERE type='forms.submitted'
    AND payload->>'issueId'=$1`,[issue.id]);
  await events.enqueue(event);
  await f.db.pool.query('DELETE FROM customfield_definitions WHERE id=$1',[custom.id]);
  while (await f.worker.tick()) { /* evaluate with current field access */ }
  assert.equal((await f.db.pool.query('SELECT status FROM automation_runs WHERE rule_id=$1',[rule.id])).rows[0].status,'success');
  const message=(await f.db.pool.query('SELECT body FROM issue_comments WHERE issue_id=$1',[issue.id])).rows[0].body;
  assert.match(message,/Данные приняты/);
  assert.doesNotMatch(message,/КД-3837/);
});

test('submitted form references in automation honor both readers after a parent becomes hidden',async t=>{
  const f=await fixture(t);
  const events=f.app.get(AutomationEvents);
  const parent=await f.issue('Перепланировка закрытого участка');
  const issue=await f.issue('Условие доставки');
  const template=await f.template('Доступ на участок');
  const form=await f.attach(issue,template);
  const fieldId=randomUUID();
  const field={id:fieldId,label:'Связанная работа',kind:'parent',required:false,help:'',
    options:[{value:parent.id,label:parent.title}]};
  await f.db.pool.query(`UPDATE issue_forms SET status='submitted',fields=fields||$2::jsonb,
    answers=answers||jsonb_build_object($3::text,$4::text) WHERE id=$1`,
  [form.id,JSON.stringify([field]),fieldId,parent.id]);
  const actor={id:f.admin.id,sysadmin:false,sessionId:''};
  const owner={id:f.member.id,sysadmin:false,sessionId:''};
  const projected=()=>f.db.transaction(({client})=>events.context(actor,issue.id,{
    event:'forms.submitted',projectId:f.main.id,
    form:{id:form.id,templateId:template.id,status:'submitted',version:form.version},
  },null,client,owner));
  assert.ok(JSON.stringify(await projected()).includes(parent.id));
  await f.db.pool.query(`WITH clearance AS (
    INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Ключ доступа участка',ARRAY['role:admin']) RETURNING id
  ) UPDATE issues SET security_level_id=(SELECT id FROM clearance) WHERE id=$2`,[f.main.id,parent.id]);
  const value=await projected();
  assert.ok(value);
  assert.ok(!JSON.stringify(value).includes(parent.id));
});
