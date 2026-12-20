import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {CustomFieldDefinition,FormTemplate,IssueForm,IssueOptions,WorkflowEdge} from '@taskcup/shared';
import {closedFieldsFixture,publishWorkflow} from './fixtures/closed-fields';
import {response} from './issues-fixture';

type F=Awaited<ReturnType<typeof closedFieldsFixture>>;
const publish=async(f:F,change:(edge:WorkflowEdge)=>void)=>(await publishWorkflow(f,(live,{done})=>{
  for (const flow of live.workflows) for (const edge of flow.transitions) if (edge.to===done) change(edge);
})).done;

test('an administrator goes on editing a workflow with a rule for a hidden field, and the rule works again when it returns',async t=>{
  const f=await closedFieldsFixture(t),{issue,ramp}=f;
  await publish(f,edge=>Object.assign(edge,{validators:[{kind:'regex',field:ramp.id,pattern:'^Юг$'}]}));
  await f.hide(ramp.id);
  const done=await publish(f,edge=>{edge.name='Принять на склад';});
  await f.hide(ramp.id,null);
  const reply=await f.request(f.member,'/issues/'+issue.key,'PATCH',{statusId:done});
  assert.equal(reply.status,422,await reply.text());
});

for (const access of ['public','limited'] as const) test('a form neither shows nor asks for a hidden field: '+access,async t=>{
  const f=await closedFieldsFixture(t);
  const state=await f.create<CustomFieldDefinition>(f.mainPath+'/custom-fields',{name:'Состояние пломбы',kind:'select',options:['Цела','Нет']}),lost=state.options[1]!.id;
  const [subject,seal,reason]=[randomUUID(),randomUUID(),randomUUID()];
  const {types}=await response<IssueOptions>(await f.request(f.admin,f.mainPath+'/issue-options'),200),typeId=types.find(type=>type.isDefault)!.id;
  const fields=[{id:subject,label:'Тема',kind:'text',mapping:'title',required:true},{id:seal,label:'Пломба',kind:'select',required:true,mapping:{customFieldId:state.id},
    options:state.options.map(({id,name})=>({value:id,label:name}))},
    {id:reason,label:'Почему без пломбы',kind:'text',required:true,condition:{fieldId:seal,values:[lost]}}];
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  const form=await f.create<FormTemplate>(f.mainPath+'/forms',{name:'Осмотр',typeId,access,reporterId:access==='public'?f.admin.id:null,fields});
  const attached=await f.create<IssueForm>('/issues/'+f.issue.key+'/forms',{templateId:form.id,version:form.version});
  await f.hide(state.id);
  const shown=await response<FormTemplate>(await f.request(f.member,'/forms/share/'+form.id),200);
  assert.deepEqual(shown.fields.map(({id})=>id),[subject]);
  const listed=await response<{items:IssueForm[]}>(await f.request(f.member,'/issues/'+f.issue.key+'/forms'),200);
  assert.deepEqual(listed.items.find(({id})=>id===attached.id)!.fields.map(({id})=>id),[subject]);
  if (access==='limited') await response(await f.request(f.member,'/forms/share/'+form.id,'POST',{version:form.version,answers:{[subject]:'Осмотреть тару'}}),201);
  const managed=await response<FormTemplate>(await f.request(f.admin,f.mainPath+'/forms/'+form.id),200);
  const edited=await response<FormTemplate>(await f.request(f.admin,f.mainPath+'/forms/'+form.id,'PATCH',
    {name:'Осмотр тары',typeId,access,reporterId:form.reporterId,fields:managed.fields,version:form.version}),200);
  await f.hide(state.id,null);
  const back=await response<FormTemplate>(await f.request(f.member,'/forms/share/'+form.id),200);
  assert.deepEqual([edited.name,back.fields.map(({id})=>id)],['Осмотр тары',[subject,seal,reason]]);
});
