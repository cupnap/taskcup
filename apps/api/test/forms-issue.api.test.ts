import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {FormTemplate,Issue,IssueForm,IssueHistory,Page} from '@taskcup/shared';
import {issueFixture,rejected,response} from './issues-fixture';

test('members discover enabled templates, while hidden forms use the common 404 body',async t=>{
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/forms';
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Проверка пропуска'}),201);
  const title=randomUUID();
  const fields=[{id:title,label:'Тема',kind:'text',mapping:'title',required:true}];
  const root={name:'Опрос для участников',typeId:issue.typeId,fields};
  const active=await response<FormTemplate>(await f.request(f.admin,path,'POST',root),201);
  await response(await f.request(f.admin,path,'POST',{...root,name:'Отключённый опрос',enabled:false}),201);
  const list=await response<{items:{id:string;reporterId?:string}[]}>(await f.request(f.viewer,path),200);
  assert.deepEqual(list.items.map(row=>row.id),[active.id]);
  assert.equal(list.items[0]?.reporterId,undefined);
  await response(await f.request(f.viewer,path+'/context'),200);
  await rejected(await f.request(f.member,path,'POST',root),403,'FORBIDDEN');
  const formPath='/issues/'+issue.key+'/forms';
  const hidden={error:{code:'NOT_FOUND',message:'Ресурс не найден.'}};
  assert.deepEqual(await response(await f.request(f.outsider,formPath),404),hidden);
  assert.deepEqual(await response(await f.request(f.outsider,path),404),hidden);
  assert.deepEqual(await response(await f.request(f.member,'/issues/SHIP-999999/forms'),404),hidden);
  assert.deepEqual(await response(await f.request(f.member,formPath+'/'+randomUUID(),'PATCH',{version:1,status:'open'}),404),hidden);
  const other=await f.project('GUARD');
  const issueOther=await response<Issue>(await f.request(f.admin,'/projects/'+other.id+'/issues','POST',{title:'Другой проект'}),201);
  const otherForm=await response<FormTemplate>(await f.request(f.admin,'/projects/'+other.id+'/forms','POST',{...root,typeId:issueOther.typeId}),201);
  const invalid=await response<{error:{message:string}}>(await f.request(f.member,formPath,'POST',{templateId:otherForm.id,version:1}),400);
  assert.match(invalid.error.message,/шаблон формы/i);
  for (const [invalidPath,method,input] of [
    ['/projects/garbage/forms','GET'],
    [path+'?available=maybe','GET'],
    [path+'/garbage','GET'],
    [path+'/'+active.id+'?version=99999999999','DELETE'],
    ['/issues/%00%FF/forms','GET'],
    [formPath+'?limit=-1','GET'],
    [formPath+'?cursor=broken','GET'],
    [formPath+'/templates?cursor=%7B','GET'],
    [formPath,'POST',{templateId:active.id,version:1e20}],
    [formPath,'POST',{templateId:active.id,version:1,answers:[1,2]}],
    [formPath,'POST',{templateId:active.id,version:1,answers:{[title]:{nested:true}}}],
    [formPath+'/copy','POST',{sourceIssueKey:'SHIP-99999999999999',sourceFormId:randomUUID(),version:1}],
  ] as const) {
    const result=await f.request(f.member,invalidPath,method,input);
    assert.ok(result.status>=400 && result.status<500,invalidPath+' returned '+result.status);
  }
});

test('form removal checks permissions, rejects stale revisions, and records the form name',async t=>{
  const f=await issueFixture(t);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Проверка двери'}),201);
  const title=randomUUID();
  const template=await response<FormTemplate>(await f.request(f.admin,'/projects/'+f.main.id+'/forms','POST',{
    name:'Акт осмотра двери',typeId:issue.typeId,lockOnSubmit:true,
    fields:[{id:title,label:'Тема',kind:'text',mapping:'title',required:true}],
  }),201);
  const forms='/issues/'+issue.key+'/forms';
  const item=await response<IssueForm>(await f.request(f.member,forms,'POST',{templateId:template.id,version:1}),201);
  const path=forms+'/'+item.id;
  const lock=await response<IssueForm>(await f.request(f.member,path,'PATCH',{version:1,status:'submitted'}),200);
  await rejected(await f.request(f.viewer,path+'?version='+lock.version,'DELETE'),403,'FORBIDDEN');
  await rejected(await f.request(f.member,path+'?version='+lock.version,'DELETE'),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,path+'?version=1','DELETE'),409,'FORM_CONFLICT');
  await rejected(await f.request(f.admin,forms+'/мусор?version=2','DELETE'),400,'INVALID_INPUT');
  const result=await Promise.all([f.request(f.admin,path+'?version=2','DELETE'),f.request(f.admin,path+'?version=2','DELETE')]);
  assert.deepEqual(result.map(r=>r.status).sort(),[204,404]);
  const {items}=await response<{items:IssueForm[]}>(await f.request(f.member,forms),200);
  assert.deepEqual(items,[]);
  const history=await response<Page<IssueHistory>>(await f.request(f.member,'/issues/'+issue.key+'/history'),200);
  const removal=history.items.find(change=>change.field==='forms' && change.after===null);
  assert.deepEqual(removal?.before,{name:template.name,status:'locked'});
  const {rows}=await f.db.pool.query('SELECT type FROM outbox_events WHERE type=$1 AND payload->>\'formId\'=$2',['forms.removed',item.id]);
  assert.equal(rows.length,1);
});

test('issue form lifecycle maps answers, preserves private history and rejects a stale concurrent update',async t=>{
  const f=await issueFixture(t);
  const options=await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.admin,f.options),200);
  const title=randomUUID(), note=randomUUID(), quantity=randomUUID();
  const form=await response<FormTemplate>(await f.request(f.admin,'/projects/'+f.main.id+'/forms','POST',{
    name:'Акт по рейсу',typeId:options.types.find(type=>!type.subtask)!.id,
    fields:[
      {id:title,label:'Тема',kind:'text',mapping:'title',required:true},
      {id:note,label:'Детали',kind:'textarea',mapping:'description'},
      {id:quantity,label:'Количество мест',kind:'number',required:true},
    ],
    lockOnSubmit:true,
  }),201);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Терминал перевозчика',typeId:form.typeId,description:'Текущая запись'}),201);
  const path='/issues/'+issue.key+'/forms';
  const open={templateId:form.id,version:form.version,answers:{[quantity]:3}};
  await rejected(await f.request(f.viewer,path,'POST',open),403,'FORBIDDEN');
  const invisible=await response(await f.request(f.outsider,path),404);
  assert.deepEqual(invisible,await response(await f.request(f.outsider,'/issues/SHIP-999999/forms'),404));
  await rejected(await f.request(f.member,path,'POST',{...open,templateId:'некорректный'}),400,'INVALID_INPUT');
  const attached=await response<IssueForm>(await f.request(f.member,path,'POST',open),201);
  assert.equal(attached.status,'open');
  assert.equal(attached.answers[title],issue.title);
  assert.equal(attached.answers[note],issue.description);
  await rejected(await f.request(f.member,path+'/мусор','PATCH',{version:1,status:'submitted'}),400,'INVALID_INPUT');

  const specific=path+'/'+attached.id;
  await rejected(await f.request(f.member,specific,'PATCH',{version:1,answers:{[quantity]:'три'}}),400,'INVALID_INPUT');
  await rejected(await f.request(f.member,specific,'PATCH',{version:1,status:'locked'}),403,'FORBIDDEN');
  await response(await f.request(f.member,'/issues/'+issue.key,'PATCH',{title:'Сканер на терминале перезапущен'}),200);
  const mapped={[title]:'Отказал сканер на терминале',[quantity]:4};
  await rejected(await f.request(f.member,specific,'PATCH',{version:1,answers:mapped}),409,'FORM_CONFLICT');
  await rejected(await f.request(f.member,specific,'PATCH',{version:1,issueVersion:attached.issueVersion,answers:mapped}),409,'FORM_CONFLICT');
  const {items:[current]}=await response<Page<IssueForm>>(await f.request(f.member,path),200);
  const update={version:1,issueVersion:current!.issueVersion,answers:mapped,status:'submitted'};
  const parallel=await Promise.all([f.request(f.member,specific,'PATCH',update),f.request(f.member,specific,'PATCH',update)]);
  assert.deepEqual(parallel.map(item=>item.status).sort(),[200,409]);
  const accepted=await response<IssueForm>(parallel.find(item=>item.ok)!,200);
  assert.equal(accepted.version,2);
  assert.equal(accepted.status,'locked');
  await rejected(await f.request(f.admin,specific,'PATCH',{version:2,answers:{[quantity]:5}}),400,'INVALID_INPUT');
  assert.equal((await response<Issue>(await f.request(f.viewer,'/issues/'+issue.key),200)).title,update.answers[title]);
  await rejected(await f.request(f.member,specific,'PATCH',{version:2,status:'open'}),403,'FORBIDDEN');
  const reopened=await response<IssueForm>(await f.request(f.admin,specific,'PATCH',{version:2,status:'open'}),200);
  assert.equal(reopened.status,'open');
  const read=await response<{items:IssueForm[]}>(await f.request(f.viewer,path),200);
  assert.deepEqual(read.items.map(item=>item.id),[attached.id]);
  await rejected(await f.request(f.viewer,path+'/copy','POST',{
    sourceIssueKey:issue.key,sourceFormId:attached.id,version:reopened.version,
  }),403,'FORBIDDEN');
  const copy=await response<IssueForm>(await f.request(f.member,path+'/copy','POST',{
    sourceIssueKey:issue.key,sourceFormId:attached.id,version:reopened.version,
  }),201);
  assert.notEqual(copy.id,attached.id);
  assert.equal(copy.answers[quantity],4);
  const {rows}=await f.db.pool.query<{type:string;payload:Record<string,unknown>}>(`SELECT type,payload FROM outbox_events
    WHERE payload->>'issueId'=$1 AND type LIKE 'forms.%' ORDER BY position`,[issue.id]);
  assert.deepEqual(rows.map(row=>row.type),['forms.attached','forms.submitted','forms.reopened','forms.attached']);
  for (const row of rows) assert.deepEqual(Object.keys(row.payload).filter(key=>key!=='formVersion' && key!=='completedTemplateIds').sort(),['actorId','formId','issueId','projectId','status','templateId']);
  await f.db.pool.query('UPDATE issues SET archived_at=now() WHERE id=$1',[issue.id]);
  const archived=await response(await f.request(f.member,specific,'PATCH',{version:reopened.version,status:'submitted'}),404);
  assert.deepEqual(archived,await response(await f.request(f.member,'/issues/SHIP-999999/forms/'+attached.id,'PATCH',
    {version:reopened.version,status:'submitted'}),404));
});

test('cross-project form copy transfers responses and removes mappings unavailable in the destination',async t=>{
  const f=await issueFixture(t);
  const destinationProject=await f.project('RAIL');
  const origin=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Досмотр в порту'}),201);
  const target=await response<Issue>(await f.request(f.admin,'/projects/'+destinationProject.id+'/issues','POST',{title:'Заявка на обработку'}),201);
  const custom=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/custom-fields','POST',{
    name:'Проходная',kind:'text',
  }),201);
  const title=randomUUID(),gate=randomUUID();
  const template=await response<FormTemplate>(await f.request(f.admin,'/projects/'+f.main.id+'/forms','POST',{
    name:'Контроль допуска',typeId:origin.typeId,fields:[
      {id:title,label:'Тема',kind:'text',mapping:'title',required:true},
      {id:gate,label:'Номер проходной',kind:'text',mapping:{customFieldId:custom.id}},
    ],
  }),201);
  const attached=await response<IssueForm>(await f.request(f.admin,'/issues/'+origin.key+'/forms','POST',{
    templateId:template.id,version:template.version,answers:{[gate]:'Терминал Б'},
  }),201);
  const path='/issues/'+target.key+'/forms/copy';
  const input={sourceIssueKey:origin.key,sourceFormId:attached.id,version:attached.version};
  const copied=await response<IssueForm>(await f.request(f.admin,path,'POST',input),201);
  assert.equal(copied.answers[gate],'Терминал Б');
  assert.equal(copied.fields.find(field=>field.id===gate)?.mapping,undefined);
  assert.equal((await response<Issue>(await f.request(f.admin,'/issues/'+target.key),200)).title,origin.title);
  assert.equal(copied.submitterEmail,null);
});
