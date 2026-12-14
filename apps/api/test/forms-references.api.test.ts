import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {FormTemplate,Issue,IssueForm,IssueOptions,Page,Sprint} from '@taskcup/shared';
import {issueFixture,rejected,response} from './issues-fixture';

test('forms link groups, parent, sprint and affected services to canonical work item fields',async t=>{
  const f=await issueFixture(t);
  const base='/projects/'+f.main.id;
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Обычная заявка'}),201);
  const {types}=await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const parent=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Обновление сети склада',typeId:types.find(type=>type.epic)!.id}),201);
  const {rows:[board]}=await f.db.pool.query<{id:string}>('SELECT id FROM boards WHERE project_id=$1',[f.main.id]);
  const sprint=await response<Sprint>(await f.request(f.admin,'/boards/'+board!.id+'/sprints','POST',{name:'Смена перед праздниками'}),201);
  const service=await response<{id:string;name:string}>(await f.request(f.admin,base+'/components','POST',{name:'Шлюз сканеров'}),201);
  const group=await response<{id:string}>(await f.request(f.admin,base+'/custom-fields','POST',{name:'Ответственные за сеть',kind:'groups'}),201);
  const {rows:[team]}=await f.db.pool.query<{id:string}>('INSERT INTO permission_groups(name) VALUES($1) RETURNING id',
    ['Сетевые инженеры']);
  const titleId=randomUUID(),groupsId=randomUUID(),parentId=randomUUID(),sprintId=randomUUID(),servicesId=randomUUID();
  const choice=(value:string,label:string)=>[{value,label}];
  const fields=[
    {id:titleId,label:'Тема',kind:'text',mapping:'title',required:true},
    {id:groupsId,label:'Команды',kind:'multigroup',mapping:{customFieldId:group.id},options:choice(team!.id,'Сетевые инженеры')},
    {id:parentId,label:'Родитель',kind:'parent',mapping:'parentId',options:choice(parent.id,parent.title)},
    {id:sprintId,label:'Спринт',kind:'sprint',mapping:'sprint',options:choice(sprint.id,sprint.name)},
    {id:servicesId,label:'Затронутые сервисы',kind:'multiselect',mapping:'affectedServices',options:choice(service.id,service.name)},
  ];
  const root={name:'Сбой в сети',typeId:issue.typeId,fields};
  const template=await response<FormTemplate>(await f.request(f.admin,base+'/forms','POST',root),201);
  const path='/forms/share/'+template.id;
  const payload={version:1,answers:{
    [titleId]:'Проверить перегрузку шлюза',[groupsId]:[team!.id],[parentId]:parent.id,[sprintId]:sprint.id,[servicesId]:[service.id],
  }};
  const {issueKey}=await response<{issueKey:string}>(await f.request(f.admin,path,'POST',payload),201);
  const issuePath='/issues/'+issueKey;
  const created=await response<Issue>(await f.request(f.admin,issuePath),200);
  assert.equal(created.parentId,parent.id);
  assert.equal(created.extensions?.sprint,sprint.id);
  assert.deepEqual(created.extensions?.customFields,{[group.id]:[team!.id]});
  assert.deepEqual(created.extensions?.components,[{id:service.id,name:service.name,archived:false}]);
  for (const predicate of [
    'parent = '+parent.key,'sprint = '+JSON.stringify(sprint.name),'component = '+JSON.stringify(service.name),
    '"Ответственные за сеть" = "Сетевые инженеры"',
  ]) {
    const search='/query/search?'+new URLSearchParams({q:'key = '+issueKey+' AND '+predicate});
    const {items}=await response<Page<{key:string}>>(await f.request(f.admin,search),200);
    assert.deepEqual(items.map(item=>item.key),[issueKey],predicate);
  }
  const attached=await response<IssueForm>(await f.request(f.admin,issuePath+'/forms','POST',
    {templateId:template.id,version:template.version}),201);
  assert.equal(attached.answers[parentId],parent.id);
  assert.equal(attached.answers[sprintId],sprint.id);
  const changePath=issuePath+'/forms/'+attached.id;
  const change={version:attached.version,issueVersion:attached.issueVersion,answers:{[parentId]:null,[sprintId]:null}};
  await response(await f.request(f.admin,changePath,'PATCH',change),200);
  const cleared=await response<Issue>(await f.request(f.admin,issuePath),200);
  assert.equal(cleared.parentId,null);
  assert.equal(cleared.extensions?.sprint,undefined);
  await rejected(await f.request(f.admin,changePath,'PATCH',change),409,'FORM_CONFLICT');
  const options=base+'/forms/reference-options?typeId='+issue.typeId+'&kind=parent';
  const page=await response<Page<{value:string;label:string}>>(await f.request(f.admin,options+'&q='+encodeURIComponent('сети')),200);
  assert.ok(page.items.some(option=>option.value===parent.id));
  await rejected(await f.request(f.admin,options.replace(issue.typeId,'мусор')),400,'INVALID_INPUT');
  const foreign=await f.project('CROSS');
  const {rows:[foreignBoard]}=await f.db.pool.query<{id:string}>('SELECT id FROM boards WHERE project_id=$1',[foreign.id]);
  const other=await response<Sprint>(await f.request(f.admin,'/boards/'+foreignBoard!.id+'/sprints','POST',{name:'Чужая очередь'}),201);
  const unknown=await response(await f.request(f.admin,path,'POST',{...payload,answers:{...payload.answers,[sprintId]:randomUUID()}}),400);
  assert.deepEqual(await response(await f.request(f.admin,path,'POST',{...payload,answers:{...payload.answers,[sprintId]:other.id}}),400),unknown);
  await rejected(await f.request(f.member,path,'POST',payload),400,'INVALID_INPUT');
  const memberView=await response<FormTemplate>(await f.request(f.member,path),200);
  assert.ok(!JSON.stringify(memberView).includes(team!.id));
  const parentOnly={...payload,answers:{[titleId]:'Проверить обновление',[parentId]:parent.id}};
  const memberIssue=await response<{issueKey:string}>(await f.request(f.member,path,'POST',parentOnly),201);
  await f.db.pool.query(`WITH hidden AS (
    INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Схема доступа сети',ARRAY['role:admin']) RETURNING id
  ) UPDATE issues SET security_level_id=(SELECT id FROM hidden) WHERE id=$2`,[f.main.id,parent.id]);
  const hiddenParent=await response(await f.request(f.member,path,'POST',parentOnly),400);
  const missingParent={...parentOnly,answers:{...parentOnly.answers,[parentId]:randomUUID()}};
  assert.deepEqual(await response(await f.request(f.member,path,'POST',missingParent),400),hiddenParent);
  const hiddenFields=await response<FormTemplate>(await f.request(f.member,path),200);
  assert.ok(!JSON.stringify(hiddenFields).includes(parent.id));
  for (const suffix of ['/forms','/forms/templates']) {
    const item=await response(await f.request(f.member,'/issues/'+memberIssue.issueKey+suffix),200);
    assert.ok(!JSON.stringify(item).includes(parent.id),suffix);
    assert.ok(!JSON.stringify(item).includes(parent.title),suffix);
  }
  const adminView=await response<FormTemplate>(await f.request(f.admin,path),200);
  assert.ok(JSON.stringify(adminView).includes(parent.id));
  await rejected(await f.request(f.outsider,path),404,'NOT_FOUND');
  await rejected(await f.request(f.member,options),403,'FORBIDDEN');
});

test('organization forms check the submitter’s parent visibility before using the default reporter',async t=>{
  const f=await issueFixture(t);
  const {types}=await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Расчёт загрузки склада'}),201);
  const parent=await response<Issue>(await f.request(f.admin,f.list,'POST',
    {title:'Переразметка зоны отгрузки',typeId:types.find(type=>type.epic)!.id}),201);
  const titleId=randomUUID(),parentId=randomUUID();
  const route='/projects/'+f.main.id+'/forms';
  const template={
    name:'Согласовать зону отгрузки',typeId:issue.typeId,reporterId:f.admin.id,
    fields:[
      {id:titleId,label:'Тема',kind:'text',mapping:'title',required:true},
      {id:parentId,label:'Связанная задача',kind:'parent',mapping:'parentId',
        options:[{value:parent.id,label:parent.title}]},
    ],
  };
  await rejected(await f.request(f.admin,route,'POST',{...template,access:'public'}),400,'INVALID_INPUT');
  const form=await response<FormTemplate>(await f.request(f.admin,route,'POST',{...template,access:'organization'}),201);
  const url='/forms/share/'+form.id;
  const input={version:1,answers:{[titleId]:'Перенести зону отгрузки',[parentId]:parent.id}};
  assert.ok(JSON.stringify(await response(await f.request(f.viewer,url),200)).includes(parent.id));
  assert.ok(!JSON.stringify(await response(await f.request(f.outsider,url),200)).includes(parent.id));
  const denied=await response(await f.request(f.outsider,url,'POST',input),400);
  const missing={...input,answers:{...input.answers,[parentId]:randomUUID()}};
  assert.deepEqual(await response(await f.request(f.outsider,url,'POST',missing),400),denied);
  assert.deepEqual(await response(await f.request(f.viewer,url,'POST',input),201),{submitted:true});
  const {rows:[created]}=await f.db.pool.query(`SELECT i.author_id,i.parent_id,r.submitter_id FROM issue_forms r
    JOIN issues i ON i.id=r.issue_id WHERE r.template_id=$1`,[form.id]);
  assert.deepEqual(created,{author_id:f.admin.id,parent_id:parent.id,submitter_id:f.viewer.id});
});

test('template edits preserve fields and options outside the current administrator’s visibility',async t=>{
  const f=await issueFixture(t);
  const {types}=await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const epicType=types.find(type=>type.epic)!.id;
  const typeId=types.find(type=>!type.epic&&!type.subtask)!.id;
  const [visible,hidden]=await Promise.all(['Обновление склада','Смена поставщика'].map(title=>
    f.request(f.admin,f.list,'POST',{title,typeId:epicType}).then(res=>response<Issue>(res,201))));
  const other=await f.user('Второй администратор');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[f.main.id,other.id]);
  const route='/projects/'+f.main.id+'/forms';
  const titleId=randomUUID(),choiceId=randomUUID(),hiddenId=randomUUID();
  const option=(issue:Issue)=>({value:issue.id,label:issue.title});
  const template=await response<FormTemplate>(await f.request(f.admin,route,'POST',{
    name:'Акт приёмки',typeId,fields:[
      {id:titleId,label:'Тема',kind:'text',mapping:'title',required:true},
      {id:choiceId,label:'Эпик поставки',kind:'parent',options:[option(visible!),option(hidden!)]},
      {id:hiddenId,label:'Эпик закупки',kind:'parent',options:[option(hidden!)]},
    ],
  }),201);
  await f.db.pool.query(`WITH level AS (
    INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Контракт',ARRAY['user:'||$2]) RETURNING id
  ) UPDATE issues SET security_level_id=(SELECT id FROM level) WHERE id=$3`,[f.main.id,f.admin.id,hidden!.id]);
  const path=route+'/'+template.id;
  const narrow=await response<FormTemplate>(await f.request(other,path),200);
  const {id:_id,projectId:_project,...edit}=narrow;
  assert.deepEqual(edit.fields.map(field=>field.id),[titleId,choiceId]);
  assert.deepEqual(edit.fields[1]?.options.map(choice=>choice.value),[visible!.id]);
  const saved=await response<FormTemplate>(await f.request(other,path,'PATCH',{...edit,name:'Акт приёмки склада'}),200);
  assert.equal(saved.name,'Акт приёмки склада');
  assert.deepEqual(saved.fields,narrow.fields);
  assert.doesNotMatch(JSON.stringify(saved),new RegExp(hidden!.id+'|'+hidden!.title));
  const wide=await response<FormTemplate>(await f.request(f.admin,path),200);
  assert.deepEqual(wide.fields,template.fields);
  await rejected(await f.request(f.admin,path,'PATCH',edit),409,'FORM_CONFLICT');
  const {id:_wideId,projectId:_wideProject,...full}=wide;
  const removed=await response<FormTemplate>(await f.request(f.admin,path,'PATCH',{
    ...full,fields:[wide.fields[0],{...wide.fields[1],options:[option(visible!)]}],
  }),200);
  assert.deepEqual(removed.fields.map(field=>field.id),[titleId,choiceId]);
  assert.deepEqual(removed.fields[1]?.options.map(choice=>choice.value),[visible!.id]);
});

test('response edits and submissions preserve a hidden choice while visible choices remain editable',async t=>{
  const f=await issueFixture(t);
  const {types}=await response<IssueOptions>(await f.request(f.admin,f.options),200);
  const epicType=types.find(type=>type.epic)!.id;
  const typeId=types.find(type=>!type.epic&&!type.subtask)!.id;
  const create=(title:string,typeId:string)=>f.request(f.admin,f.list,'POST',{title,typeId}).then(res=>response<Issue>(res,201));
  const hidden=await create('Переговоры с перевозчиком',epicType);
  const visible=await create('Новый маршрут доставки',epicType);
  const alternate=await create('Утренний маршрут доставки',epicType);
  const issue=await create('Проверить лист доставки',typeId);
  const titleId=randomUUID(),parentId=randomUUID(),noteId=randomUUID();
  const template=await response<FormTemplate>(await f.request(f.admin,'/projects/'+f.main.id+'/forms','POST',{
    name:'Лист доставки',typeId,fields:[
      {id:titleId,label:'Тема',kind:'text',mapping:'title',required:true},
      {id:parentId,label:'Связанный эпик',kind:'parent',required:true,
        options:[hidden,visible,alternate].map(epic=>({value:epic.id,label:epic.title}))},
      {id:noteId,label:'Указания курьеру',kind:'text'},
    ],
  }),201);
  const list='/issues/'+issue.key+'/forms';
  const attach=async (parent:string)=>response<IssueForm>(await f.request(f.admin,list,'POST',{
    templateId:template.id,version:template.version,answers:{[parentId]:parent},
  }),201);
  const draft=await attach(hidden.id);
  const publicDraft=await attach(visible.id);
  await f.db.pool.query(`WITH level AS (
    INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Закрытая доставка',ARRAY['user:'||$2]) RETURNING id
  ) UPDATE issues SET security_level_id=(SELECT id FROM level) WHERE id=$3`,[f.main.id,f.admin.id,hidden.id]);
  const memberForms=await response<Page<IssueForm>>(await f.request(f.member,list),200);
  assert.doesNotMatch(JSON.stringify(memberForms),new RegExp(hidden.id+'|'+hidden.title));
  assert.equal(memberForms.items.find(item=>item.id===draft.id)?.answers[parentId],undefined);
  const editPath=list+'/'+draft.id;
  const unavailable=async (id:string)=>response(await f.request(f.member,editPath,'PATCH',{version:draft.version,answers:{[parentId]:id}}),400);
  assert.deepEqual(await unavailable(hidden.id),await unavailable(randomUUID()));
  await unavailable(alternate.id);
  const edited=await response<IssueForm>(await f.request(f.member,editPath,'PATCH',{
    version:draft.version,answers:{[noteId]:'Звонить по прибытии'},
  }),200);
  assert.equal(edited.answers[parentId],undefined);
  const readWide=async ()=> (await response<Page<IssueForm>>(await f.request(f.admin,list),200)).items.find(item=>item.id===draft.id)!;
  assert.equal((await readWide()).answers[parentId],hidden.id);
  const sent=await response<IssueForm>(await f.request(f.member,editPath,'PATCH',{version:edited.version,status:'submitted'}),200);
  assert.equal(sent.answers[parentId],undefined);
  assert.deepEqual((await readWide()).answers,{
    [parentId]:hidden.id,[noteId]:'Звонить по прибытии',[titleId]:issue.title,
  });
  const narrowEdit=await response<IssueForm>(await f.request(f.member,list+'/'+publicDraft.id,'PATCH',{
    version:publicDraft.version,status:'submitted',answers:{[noteId]:'Передать накладную',[parentId]:alternate.id},
  }),200);
  assert.equal(narrowEdit.answers[parentId],alternate.id);
  const reopened=await response<IssueForm>(await f.request(f.admin,editPath,'PATCH',{version:sent.version,status:'open'}),200);
  const replaced=await response<IssueForm>(await f.request(f.admin,editPath,'PATCH',{
    version:reopened.version,status:'submitted',answers:{[parentId]:visible.id},
  }),200);
  assert.equal(replaced.answers[parentId],visible.id);
});
