import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {FormTemplate,Issue,IssueForm} from '@taskcup/shared';
import {issueFixture,rejected,response} from './issues-fixture';

test('conditional forms validate visible answers and keep hidden fields from writing linked values',async t=>{
  const f=await issueFixture(t);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Диагностика'}),201);
  const title=randomUUID(),trigger=randomUUID(),detail=randomUUID(),time=randomUUID(),table=randomUUID(),block=randomUUID(),tags=randomUUID();
  const fields=[
    {id:title,label:'Тема',kind:'text',mapping:'title',required:true},
    {id:trigger,label:'Нужен выезд?',kind:'radio',options:[{value:'yes',label:'Да'},{value:'no',label:'Нет'}]},
    {id:detail,label:'Код площадки',kind:'text',required:true,
      condition:{fieldId:trigger,values:['yes'],mode:'any'},validation:{minLength:3,maxLength:8,pattern:'^[А-Я0-9]+$'}},
    {id:time,label:'Время выезда',kind:'time',condition:{fieldId:trigger,values:['yes'],mode:'any'}},
    {id:tags,label:'Метки выезда',kind:'labels',mapping:'labels',condition:{fieldId:trigger,values:['yes'],mode:'any'}},
    {id:table,label:'Участники',kind:'table',columns:['Имя','Роль']},
    {id:block,label:'Инструкция',kind:'section',content:'**Укажите** данные выезда.'},
  ];
  const path='/projects/'+f.main.id+'/forms';
  const root={name:'Выезд на площадку',typeId:issue.typeId,fields};
  const unsafe={...root,fields:root.fields.map(field=>field.id===detail?{...field,validation:{pattern:'(a+)+$'}}:field)};
  await rejected(await f.request(f.admin,path,'POST',unsafe),400,'INVALID_INPUT');
  const invalidPattern={...root,fields:root.fields.map(field=>field.id===detail?{...field,validation:{pattern:'['}}:field)};
  await rejected(await f.request(f.admin,path,'POST',invalidPattern),400,'INVALID_INPUT');
  const form=await response<FormTemplate>(await f.request(f.admin,path,'POST',root),201);
  const share='/forms/share/'+form.id;
  const post=(answers:Record<string,unknown>)=>f.request(f.member,share,'POST',{version:1,answers});
  await rejected(await post({[title]:'Вызов',[trigger]:'yes'}),400,'INVALID_INPUT');
  await rejected(await post({[title]:'Вызов',[trigger]:'yes',[detail]:'abc',[time]:'32:00'}),400,'INVALID_INPUT');
  const hidden=await response<{issueKey:string}>(await post({[title]:'Без выезда',[trigger]:'no',[detail]:'не проверять',
    [time]:'32:00',[tags]:['не-должна-сохраниться']}),201);
  const shown=await response<{issueKey:string}>(await post({[title]:'С выездом',[trigger]:'yes',[detail]:'ЦЕХ2',[time]:'17:40',
    [table]:[['Борис','Диспетчер']]}),201);
  const result=async (key:string)=>(await response<{items:IssueForm[]}>(await f.request(f.viewer,'/issues/'+key+'/forms'),200)).items[0]!;
  assert.equal((await result(hidden.issueKey)).answers[detail],undefined);
  assert.equal((await result(hidden.issueKey)).answers[time],undefined);
  assert.deepEqual((await response<Issue>(await f.request(f.viewer,'/issues/'+hidden.issueKey),200)).labels,[]);
  assert.equal((await result(shown.issueKey)).answers[time],'17:40');
  assert.deepEqual((await result(shown.issueKey)).answers[table],[['Борис','Диспетчер']]);
});

test('linked form fields create and update canonical labels, components, releases and assignee',async t=>{
  const f=await issueFixture(t);
  const initial=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Учебный рейс'}),201);
  const base='/projects/'+f.main.id;
  const component=await response<{id:string;name:string}>(await f.request(f.admin,base+'/components','POST',{name:'Терминал Север'}),201);
  const version=await response<{id:string;name:string}>(await f.request(f.admin,base+'/versions','POST',{name:'Рейс 2026.12'}),201);
  const title=randomUUID(),assignee=randomUUID(),tags=randomUUID(),modules=randomUUID(),release=randomUUID(),time=randomUUID();
  const fields=[
    {id:title,label:'Тема',kind:'text',mapping:'title',required:true},
    {id:assignee,label:'Дежурный',kind:'user',mapping:'assigneeId',options:[{value:f.member.id,label:'Ведущий Карандашей'}]},
    {id:tags,label:'Метки',kind:'labels',mapping:'labels'},
    {id:modules,label:'Компоненты',kind:'multiselect',mapping:'components',options:[{value:component.id,label:component.name}]},
    {id:release,label:'Версии',kind:'checkboxes',mapping:'fixVersions',options:[{value:version.id,label:version.name}]},
    {id:time,label:'Время наблюдения',kind:'datetime'},
  ];
  const draft={name:'Назначение дежурного',typeId:initial.typeId,fields};
  const template=await response<FormTemplate>(await f.request(f.admin,base+'/forms','POST',draft),201);
  const path='/forms/share/'+template.id;
  const answers={[title]:'Изменить маршрут',[tags]:['ночная-смена'],[assignee]:f.member.id,
    [modules]:[component.id],[release]:[version.id],[time]:'2026-11-30T08:45:00+02:00'};
  await rejected(await f.request(f.admin,path,'POST',{version:1,answers:{...answers,[modules]:[randomUUID()]}}),400,'INVALID_INPUT');
  const created=await response<{issueKey:string}>(await f.request(f.admin,path,'POST',{version:1,answers}),201);
  const issuePath='/issues/'+created.issueKey;
  const linked=await response<Issue>(await f.request(f.viewer,issuePath),200);
  assert.deepEqual(linked.labels,answers[tags]);
  assert.equal(linked.assigneeId,f.member.id);
  assert.deepEqual(linked.extensions?.components,[{id:component.id,name:component.name,archived:false}]);
  assert.deepEqual(linked.extensions?.fixVersions,[version.id]);
  const forms=issuePath+'/forms';
  const open=await response<IssueForm>(await f.request(f.admin,forms,'POST',{templateId:template.id,version:1}),201);
  assert.equal(open.answers[assignee],f.member.id);
  assert.deepEqual(open.answers[tags],answers[tags]);
  assert.deepEqual(open.answers[release],[version.id]);
  const updated=await response<IssueForm>(await f.request(f.admin,forms+'/'+open.id,'PATCH',{
    version:open.version,issueVersion:open.issueVersion,answers:{[modules]:[],[release]:[],[tags]:['перенесено']},
  }),200);
  assert.deepEqual(updated.answers[modules],[]);
  assert.deepEqual((await response<Issue>(await f.request(f.viewer,issuePath),200)).labels,['перенесено']);
});

test('cascading choices respect each branch in standalone and mapped fields',async t=>{
  const f=await issueFixture(t);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Уточнить маршрут'}),201);
  const base='/projects/'+f.main.id;
  const north=randomUUID(),south=randomUUID(),dock=randomUUID(),terminal=randomUUID(),title=randomUUID(),mapped=randomUUID(),independent=randomUUID();
  const options=[{id:north,name:'Север'},{id:dock,name:'Порт',parentId:north},
    {id:south,name:'Юг'},{id:terminal,name:'Терминал',parentId:south}];
  const target=await response<{id:string}>(await f.request(f.admin,base+'/custom-fields','POST',{name:'Место погрузки',kind:'cascade',options}),201);
  const choices=options.map(({id,name,parentId})=>({value:id,label:name,parent:parentId}));
  const root={name:'Маршрут перевозки',typeId:issue.typeId,fields:[
    {id:title,label:'Тема',kind:'text',mapping:'title',required:true},
    {id:mapped,label:'Где груз',kind:'cascade',options:choices,mapping:{customFieldId:target.id}},
    {id:independent,label:'Где встречаем',kind:'cascade',options:choices},
  ]};
  const form=await response<FormTemplate>(await f.request(f.admin,base+'/forms','POST',root),201);
  const path='/forms/share/'+form.id;
  const post=(answers:Record<string,unknown>)=>f.request(f.member,path,'POST',{version:1,answers:{[title]:'Встреча у причала',...answers}});
  await rejected(await post({[independent]:[north,terminal]}),400,'INVALID_INPUT');
  const result=await response<{issueKey:string}>(await post({[mapped]:[north,dock],[independent]:[south]}),201);
  const created=await response<Issue>(await f.request(f.viewer,'/issues/'+result.issueKey),200);
  assert.deepEqual((created.extensions?.customFields as Record<string,unknown>)?.[target.id],[north,dock]);
});
