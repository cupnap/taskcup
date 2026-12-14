import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('form templates are project-scoped, validate mapped fields and reject stale writes', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/forms';
  const title = randomUUID();
  const description = randomUUID();
  const data = {
    name:'Обращение из службы доставки',
    description:'Опишите, что случилось на маршруте.',
    access:'limited',
    fields:[
      {id:title,label:'Тема обращения',kind:'text',required:true,mapping:'title'},
      {id:description,label:'Описание и обстоятельства',kind:'textarea',required:false,mapping:'description'},
    ],
  };
  type Template = typeof data & {id:string; version:number;typeId:string};
  const options = await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.admin,f.options),200);
  const input = {...data,typeId:options.types.find(type => !type.subtask)!.id};
  await rejected(await f.request(f.viewer,path,'POST',input),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,path,'POST',{...input,typeId:'транспорт'}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,path,'POST',{...input,fields:[...input.fields,input.fields[0]]}),400,'INVALID_INPUT');
  const created = await response<Template>(await f.request(f.admin,path,'POST',input),201);
  assert.equal(created.name,data.name);
  assert.deepEqual(created.fields.map(field => field.id),[title,description]);
  assert.equal(created.version,1);
  const detail = path+'/'+created.id;
  const hidden = await response(await f.request(f.outsider,detail),404);
  assert.deepEqual(hidden,await response(await f.request(f.outsider,path+'/'+randomUUID()),404));
  await rejected(await f.request(f.admin,path+'/сломан','PATCH',{...input,version:1}),400,'INVALID_INPUT');
  const updated = await response<Template>(await f.request(f.admin,detail,'PATCH',{...input,name:'Заявка на доставку',version:1}),200);
  assert.equal(updated.version,2);
  await rejected(await f.request(f.admin,detail,'PATCH',{...input,version:1}),409,'FORM_CONFLICT');
  const page = await response<{items:Template[]}>(await f.request(f.admin,path),200);
  assert.deepEqual(page.items.map(item=>item.name),['Заявка на доставку']);
  const {rows} = await f.db.pool.query('SELECT action,object_id FROM audit_entries WHERE project_id=$1 AND action=$2',[f.main.id,'forms.manage']);
  assert.deepEqual(rows,[{action:'forms.manage',object_id:created.id},{action:'forms.manage',object_id:created.id}]);

  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Проверить старый терминал'}),201);
  assert.equal(issue.title,'Проверить старый терминал');
});

test('form API documents and enforces read, write and project administration token scopes',async t=>{
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/forms';
  const item=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Запасной считыватель'}),201);
  const input={name:'Запрос на замену оборудования',typeId:item.typeId,
    fields:[{id:randomUUID(),label:'Краткое описание',kind:'text',mapping:'title',required:true}]};
  async function token(scope:string) {
    return (await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
      name:'Проверка области '+scope,scopes:[scope],
    }),201)).secret;
  }
  function api(secret:string,route:string,method='GET',body?:unknown) {
    return fetch(f.base+route,{method,headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
      body:body===undefined?undefined:JSON.stringify(body)});
  }
  const read=await token('read'), write=await token('write'), manage=await token('project:admin');
  await rejected(await api(read,path,'POST',input),403,'FORBIDDEN');
  await rejected(await api(write,path,'POST',input),403,'FORBIDDEN');
  const template=await response<{id:string;version:number}>(await api(manage,path,'POST',input),201);
  const forms='/issues/'+item.key+'/forms';
  const attach={templateId:template.id,version:template.version};
  await rejected(await api(read,forms,'POST',attach),403,'FORBIDDEN');
  await response(await api(write,forms,'POST',attach),201);
  const list=await response<{items:{templateId:string}[]}>(await api(read,forms),200);
  assert.deepEqual(list.items.map(form=>form.templateId),[template.id]);
  type Operation={security:Record<string,string[]>[];requestBody?:{content:Record<string,unknown>}};
  const doc=await response<{paths:Record<string,Record<string,Operation>>}>(await fetch(f.base+'/openapi.json'),200);
  for (const [route,method] of [['/projects/{projectId}/forms','post'],['/issues/{issueKey}/forms','get'],['/issues/{issueKey}/forms','post']] as const) {
    const operation=doc.paths[route]?.[method];
    assert.ok(operation?.security.some(requirement=>Object.hasOwn(requirement,'bearerAuth')),route);
    if (method==='post') assert.ok(operation?.requestBody?.content['application/json'],route);
  }
});
