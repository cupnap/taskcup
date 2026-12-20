import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  workflowConditionSchema,workflowPostFunctionSchema,workflowValidatorSchema,
  type AuditEntry,type Board,type CustomFieldDefinition,type Issue,type WorkflowApprovalRound,type WorkflowApprovalStep,type WorkflowEdge,
} from '@taskcup/shared';
import {closedFieldsFixture,publishWorkflow} from './fixtures/closed-fields';
import {response} from './issues-fixture';

type F=Awaited<ReturnType<typeof closedFieldsFixture>>;
type Refusal={error:{code:string;message:string;details?:unknown}};
type Values={allows:unknown;forbids:unknown};
type Rule={kind:string;values:(f:F)=>Values|Promise<Values>;edge:(id:string)=>Partial<WorkflowEdge>;
  // What cannot be done while the field is hidden is passed over: an empty required field, its place on a screen and writing to it.
  passedOver?:'when empty'|'always'};
const text=()=>({allows:'РАЗРЕШЕНО',forbids:'ЗАПРЕЩЕНО'}),dates=()=>({allows:'2026-12-31',forbids:'2020-01-31'});
const people=(f:F)=>({allows:f.admin.id,forbids:f.viewer.id});
const rules:Record<string,Rule>={
  'a required field':{kind:'text',values:text,edge:id=>({requiredFields:[id]}),passedOver:'when empty'},
  'a transition screen':{kind:'text',values:text,edge:id=>({requiredFields:[id],screenFields:[id]}),passedOver:'when empty'},
  'field-value':{kind:'text',values:text,edge:id=>({conditions:[{kind:'field-value',field:id,value:'РАЗРЕШЕНО'}]})},
  'field-value, negated':{kind:'text',values:text,edge:id=>({conditions:[{kind:'field-value',field:id,value:'ЗАПРЕЩЕНО',negate:true}]})},
  'field-value, any of two':{kind:'text',values:text,edge:id=>({conditionMode:'any',
    conditions:[{kind:'field-value',field:id,value:'РАЗРЕШЕНО'},{kind:'field-value',field:'title',value:'Отгрузить сейчас'}]})},
  regex:{kind:'text',values:text,edge:id=>({validators:[{kind:'regex',field:id,pattern:'^РАЗРЕШЕНО$'}]})},
  'date-compare':{kind:'date',values:dates,edge:id=>({validators:[{kind:'date-compare',field:id,operator:'after',target:{kind:'date',value:'2026-01-01'}}]})},
  'date-compare, as the target':{kind:'date',values:()=>({allows:'2020-01-31',forbids:'2026-12-31'}),
    edge:id=>({validators:[{kind:'date-compare',field:'dueDate',operator:'after',target:{kind:'field',field:id}}]})},
  'user-permission':{kind:'user',values:people,edge:id=>({validators:[{kind:'user-permission',field:id,action:'issue.edit'}]})},
  'field-changed':{kind:'text',values:text,edge:id=>({validators:[{kind:'field-changed',field:id}]})},
  'set-field':{kind:'text',values:text,edge:id=>({postFunctions:[{kind:'set-field',field:id,value:'ОТГРУЖЕНО'}]}),passedOver:'always'},
  'copy-field':{kind:'text',values:text,edge:id=>({postFunctions:[{kind:'copy-field',field:id,source:'title'}]}),passedOver:'always'},
  'clear-field':{kind:'text',values:text,edge:id=>({postFunctions:[{kind:'clear-field',field:id}]}),passedOver:'always'},
  assign:{kind:'user',values:people,edge:id=>({postFunctions:[{kind:'assign',source:'field',field:id}]}),passedOver:'always'},
};

test('the rules below cover every kind of rule that names a field',()=>{
  const covered=Object.keys(rules).map(name=>name.split(',')[0]);
  const named=[workflowConditionSchema,workflowValidatorSchema,workflowPostFunctionSchema].flatMap(({options})=>
    options.filter(({shape})=>'field' in shape || 'target' in shape).map(({shape})=>shape.kind.value as string));
  assert.deepEqual(named.filter(kind=>!covered.includes(kind)),[]);
});

const refused=(reply:Response)=>reply.json() as Promise<Refusal>;

for (const [name,{kind,values,edge,passedOver}] of Object.entries(rules)) test('a transition has the same result while the source hides the field: '+name,async t=>{
  const f=await closedFieldsFixture(t),permit=await f.create<CustomFieldDefinition>(f.mainPath+'/custom-fields',{name:'Отгрузка',kind});
  const {done}=await publishWorkflow(f,(live,ids)=>{for (const flow of live.workflows) for (const item of flow.transitions) if (item.to===ids.done) Object.assign(item,edge(permit.id));});
  const cases={...await values(f),empty:undefined};
  const arrive=(value:unknown)=>f.create<Issue>(f.list,{title:'Отгрузить партию',dueDate:'2026-06-30',assigneeId:f.member.id,extensions:{customFields:value===undefined?{}:{[permit.id]:value}}});
  const issues=new Map<string,Issue[]>();
  for (const [value,stored] of Object.entries(cases)) issues.set(value,[await arrive(stored),await arrive(stored),await arrive(stored)]);
  const attempt=async({key,id}:Issue,who=f.member)=>{
    const before=await f.stored(permit.id,id),reply=await f.request(who,'/issues/'+key,'PATCH',{statusId:done});
    const {statusId,assignee}=await response<Issue>(await f.request(f.admin,'/issues/'+key),200);
    return {moved:statusId===done,assignee:assignee?.id,written:JSON.stringify(await f.stored(permit.id,id))!==JSON.stringify(before),reply};
  };
  const run=async(phase:number)=>new Map(await Promise.all([...issues].map(async([value,list])=>[value,await attempt(list[phase]!)] as const)));
  const results=(phase:Awaited<ReturnType<typeof run>>)=>Object.fromEntries([...phase].map(([value,{reply:_reply,...result}])=>[value,result]));
  const open=results(await run(0));
  await f.hide(permit.id);
  const hidden=await run(1),expected=structuredClone(open);
  if (passedOver==='when empty') expected.empty!.moved=true;
  if (passedOver==='always') for (const result of Object.values(expected)) Object.assign(result,{moved:true,written:false,assignee:f.member.id});
  assert.deepEqual(results(hidden),expected);
  for (const [value,{moved,reply}] of hidden) if (!moved) {
    const told=await refused(reply);
    assert.equal(told.error.code,'WORKFLOW_FIELD_CLOSED',value);
    assert.ok(!['Отгрузка',permit.id,'РАЗРЕШЕНО','ЗАПРЕЩЕНО','2026-','2020-'].some(secret=>JSON.stringify(told).includes(secret)),JSON.stringify(told));
    const admin=await refused((await attempt(issues.get(value)![1]!,f.admin)).reply);
    assert.equal(admin.error.code,'WORKFLOW_FIELD_CLOSED');
    assert.match(admin.error.message,/Отгрузка/u);
  }
  await f.hide(permit.id,null);
  assert.deepEqual(results(await run(2)),open);
});

// Issues whose value nobody vouches for: the source took it away, or the issue arrived while the field was hidden.
async function unanswered(f:F,field:string,value:unknown,arrive:(value:unknown)=>Promise<Issue>) {
  const taken=[await arrive(value),await arrive(value),await arrive(value)];
  await f.hide(field);
  for (const {id} of taken) await f.takeAway(field,id);
  return {'taken away':taken,'arrived later':[await arrive(undefined),await arrive(undefined),await arrive(undefined)]};
}

for (const [name,{kind,values,edge,passedOver}] of Object.entries(rules)) test('a value nobody vouches for is not an empty one: '+name,async t=>{
  const f=await closedFieldsFixture(t),permit=await f.create<CustomFieldDefinition>(f.mainPath+'/custom-fields',{name:'Отгрузка',kind});
  const {done}=await publishWorkflow(f,(live,ids)=>{for (const flow of live.workflows) for (const item of flow.transitions) if (item.to===ids.done) Object.assign(item,edge(permit.id));});
  const {allows,forbids}=await values(f);
  const arrive=(value:unknown)=>f.create<Issue>(f.list,{title:'Отгрузить партию',dueDate:'2026-06-30',assigneeId:f.member.id,
    extensions:{customFields:value===undefined?{}:{[permit.id]:value}}});
  const empty=await arrive(undefined),issues=await unanswered(f,permit.id,forbids,arrive);
  const attempt=async({key,id}:Issue)=>{
    const reply=await f.request(f.member,'/issues/'+key,'PATCH',{statusId:done}),code=reply.ok?undefined:(await refused(reply)).error.code;
    const {statusId,assignee}=await response<Issue>(await f.request(f.admin,'/issues/'+key),200);
    return {moved:statusId===done,code,assignee:assignee?.id,stored:await f.stored(permit.id,id)};
  };
  const waits={moved:false,code:'WORKFLOW_FIELD_CLOSED',assignee:f.member.id,stored:undefined},passes={...waits,moved:true,code:undefined};
  for (const [state,[issue]] of Object.entries(issues)) assert.deepEqual(await attempt(issue!),passedOver?passes:waits,state+', hidden');
  await f.hide(permit.id,null);
  const asEmpty=await attempt(empty);
  for (const [state,[,issue,answered]] of Object.entries(issues)) {
    const shown=await attempt(issue!);
    // Nobody could fill the field in an issue created here while it was hidden, and no source will: the source shows it again empty.
    if (state==='arrived later') assert.deepEqual(shown,asEmpty,state);
    else if (passedOver==='when empty') assert.deepEqual(shown,{...waits,code:'WORKFLOW_REQUIRED_FIELD'},state);
    else if (name==='set-field' || name==='copy-field') assert.deepEqual({...shown,stored:typeof shown.stored},{...passes,stored:'string'},state);
    else assert.deepEqual(shown,passedOver?passes:waits,state);
    await response(await f.request(f.member,'/issues/'+answered!.key,'PATCH',{extensions:{customFields:{[permit.id]:allows}}}),200);
    if (name!=='field-changed') assert.equal((await attempt(answered!)).moved,true,state+', then entered');
  }
});

test('an empty value somebody vouches for is an empty one again',async t=>{
  const f=await closedFieldsFixture(t);
  const {done}=await publishWorkflow(f,(live,ids)=>{for (const flow of live.workflows) for (const item of flow.transitions)
    if (item.to===ids.done) item.conditions=[{kind:'field-value',field:f.seal.id,value:'ЗАПРЕЩЕНО',negate:true}];});
  await f.hide(f.seal.id);
  await f.takeAway(f.seal.id,f.issue.id);
  await f.hide(f.seal.id,null);
  const move=()=>f.request(f.member,'/issues/'+f.issue.key,'PATCH',{statusId:done});
  assert.equal((await refused(await move())).error.code,'WORKFLOW_FIELD_CLOSED');
  await response(await f.request(f.member,'/issues/'+f.issue.key,'PATCH',{extensions:{customFields:{[f.seal.id]:null}}}),200);
  await response(await move(),200);
});

// As in a project made from a template: no source gives values, so nobody but people can tell one.
test('an issue created while a field was hidden has an empty value once an administrator shows the field again',async t=>{
  const f=await closedFieldsFixture(t);
  const {done}=await publishWorkflow(f,(live,ids)=>{for (const flow of live.workflows) for (const item of flow.transitions)
    if (item.to===ids.done) item.conditions=[{kind:'field-value',field:f.seal.id,value:'ЗАПРЕЩЕНО',negate:true}];});
  await f.hide(f.seal.id);
  const issue=await f.create<Issue>(f.list,{title:'Отгрузить партию'});
  const move=()=>f.request(f.member,'/issues/'+issue.key,'PATCH',{statusId:done});
  assert.equal((await refused(await move())).error.code,'WORKFLOW_FIELD_CLOSED');
  await response(await f.request(f.admin,f.mainPath+'/custom-fields/'+f.seal.id+'/show-again','POST'),200);
  await response(await move(),200);
});

const writes:Record<string,(f:F,person:string)=>NonNullable<WorkflowEdge['postFunctions']>[number]>={
  assign:(_f,person)=>({kind:'assign',source:'field',field:person}),
  'copy into a custom field':f=>({kind:'copy-field',field:f.ramp.id,source:f.seal.id}),
  'copy into the title':f=>({kind:'copy-field',field:'title',source:f.seal.id}),
  'copy into the description':f=>({kind:'copy-field',field:'description',source:f.seal.id}),
};
for (const [name,rule] of Object.entries(writes)) test('nothing from a hidden field gets into sight, and the journal tells an administrator why: '+name,async t=>{
  const f=await closedFieldsFixture(t),person=await f.create<CustomFieldDefinition>(f.mainPath+'/custom-fields',{name:'Инспектор',kind:'user'});
  const {done}=await publishWorkflow(f,(live,ids)=>{for (const flow of live.workflows) for (const item of flow.transitions) if (item.to===ids.done) item.postFunctions=[rule(f,person.id)];});
  const issue=await f.create<Issue>(f.list,{title:'Осмотреть груз',assigneeId:f.member.id,extensions:{customFields:{[person.id]:f.admin.id,[f.seal.id]:'ПЛОМБА-7741',[f.ramp.id]:'Север'}}});
  await f.hide(person.id);
  await f.hide(f.seal.id);
  await response(await f.request(f.member,'/issues/'+issue.key,'PATCH',{statusId:done}),200);
  const {assignee,title,description}=await response<Issue>(await f.request(f.viewer,'/issues/'+issue.key),200);
  assert.deepEqual([assignee?.id,title,description,await f.stored(f.ramp.id,issue.id)],[f.member.id,'Осмотреть груз','','Север']);
  const {items}=await response<{items:AuditEntry[]}>(await f.request(f.admin,'/admin/audit?action=workflow.rule.skip'),200);
  assert.deepEqual(items.map(({objectId,projectId,objectName})=>({objectId,projectId,objectName})),
    [{objectId:issue.id,projectId:f.main.id,objectName:name==='assign'?'Инспектор':'Номер пломбы'}]);
});

type Approval={kind:string;values:(f:F)=>Promise<Values>;step:(id:string,f:F)=>Partial<WorkflowApprovalStep>|Promise<Partial<WorkflowApprovalStep>>};
const person=(f:F)=>Promise.resolve({allows:f.member.id,forbids:f.viewer.id});
const approvals:Record<string,Approval>={
  'excludes a person':{kind:'user',values:f=>Promise.resolve({allows:f.viewer.id,forbids:f.member.id}),
    step:(id,f)=>({approverIds:[f.member.id,f.viewer.id],exclude:[id],requiredApprovals:1})},
  'excludes a member of a group':{kind:'user',values:f=>Promise.resolve({allows:f.viewer.id,forbids:f.member.id}),
    step:async(id,f)=>({source:{kind:'groups',groupIds:[await f.group('Приёмка',[f.member.id,f.viewer.id])]},exclude:[id],requiredApprovals:1})},
  'names the approvers':{kind:'user',values:person,step:id=>({source:{kind:'field',fieldId:id}})},
  'names a group of approvers':{kind:'group',values:async f=>({allows:await f.group('Смена А',[f.member.id]),forbids:await f.group('Смена Б',[f.viewer.id])}),
    step:id=>({source:{kind:'field',fieldId:id},requiredApprovals:1})},
};
for (const [name,{kind,values,step}] of Object.entries(approvals)) test('an approval has the same approvers while the source hides the field that '+name,async t=>{
  const f=await closedFieldsFixture(t),field=await f.create<CustomFieldDefinition>(f.mainPath+'/custom-fields',{name:'Приёмщик',kind});
  const rule=await step(field.id,f);
  const {review,done}=await publishWorkflow(f,(live,ids)=>{for (const flow of live.workflows)
    flow.approvals=[{statusId:ids.review,name:'Приёмка',approvedStatusId:ids.done,declinedStatusId:ids.todo,approverIds:[],...rule}];});
  const cases={...await values(f),empty:undefined},issues=new Map<string,Issue[]>();
  const arrive=(value:unknown)=>f.create<Issue>(f.list,{title:'Принять работы',extensions:{customFields:value===undefined?{}:{[field.id]:value}}});
  for (const [value,stored] of Object.entries(cases)) issues.set(value,[await arrive(stored),await arrive(stored),await arrive(stored),await arrive(stored)]);
  const enter=({key}:Issue)=>f.request(f.admin,'/issues/'+key,'PATCH',{statusId:review}).then(reply=>response(reply,200));
  const round=async({key}:Issue,who:typeof f.admin)=>(await response<{items:WorkflowApprovalRound[]}>(await f.request(who,'/issues/'+key+'/approvals'),200)).items[0]!;
  const vote=async(issue:Issue)=>{
    const {id,approvals:listed}=await round(issue,f.member),reply=await f.request(f.member,'/issues/'+issue.key+'/approvals/'+id+'/decision','POST',{decision:'approve'});
    const {statusId}=await response<Issue>(await f.request(f.admin,'/issues/'+issue.key),200);
    return {approvers:listed.map(({id:person})=>person).sort(),status:reply.status,done:statusId===done};
  };
  const run=async(phase:number,entered=false)=>{
    const results:Record<string,unknown>={};
    for (const [value,list] of issues) {
      if (!entered) await enter(list[phase]!);
      results[value]=await vote(list[phase]!);
    }
    return results;
  };
  for (const list of issues.values()) await enter(list[3]!);
  const open=await run(0);
  await f.hide(field.id);
  assert.deepEqual(await run(1),open);
  assert.deepEqual(await run(3,true),open);
  const [,waiting]=issues.get('empty')!,told=[await round(waiting!,f.member),await round(waiting!,f.admin)].map(({needsApprovers,closedFields})=>({needsApprovers,closedFields}));
  if (name.startsWith('names')) assert.deepEqual(told,[{needsApprovers:true,closedFields:[]},{needsApprovers:true,closedFields:['Приёмщик']}]);
  else assert.deepEqual(told.map(({closedFields})=>closedFields),[undefined,undefined]);
  await f.hide(field.id,null);
  assert.deepEqual(await run(2),open);
});

for (const [name,{kind,values,step}] of Object.entries(approvals)) test('nobody approves by a value nobody vouches for: the field that '+name,async t=>{
  const f=await closedFieldsFixture(t),field=await f.create<CustomFieldDefinition>(f.mainPath+'/custom-fields',{name:'Приёмщик',kind});
  const rule=await step(field.id,f),{forbids,allows}=await values(f);
  const {review}=await publishWorkflow(f,(live,ids)=>{for (const flow of live.workflows)
    flow.approvals=[{statusId:ids.review,name:'Приёмка',approvedStatusId:ids.done,declinedStatusId:ids.todo,approverIds:[],...rule}];});
  const enter=({key}:Issue)=>f.request(f.admin,'/issues/'+key,'PATCH',{statusId:review}).then(reply=>response(reply,200));
  const arrive=(value:unknown)=>f.create<Issue>(f.list,{title:'Принять работы',extensions:{customFields:value===undefined?{}:{[field.id]:value}}});
  const before=await arrive(forbids),outcome=async({key}:Issue,who=f.member)=>{
    const {items:[round]}=await response<{items:WorkflowApprovalRound[]}>(await f.request(f.admin,'/issues/'+key+'/approvals'),200);
    const {status}=await f.request(who,'/issues/'+key+'/approvals/'+round!.id+'/decision','POST',{decision:'approve'});
    return {voted:status===201,needsApprovers:round!.needsApprovers,closedFields:round!.closedFields};
  };
  await enter(before);
  const empty=await arrive(undefined),issues=await unanswered(f,field.id,forbids,arrive),waits={voted:false,needsApprovers:true,closedFields:['Приёмщик']};
  await f.takeAway(field.id,before.id);
  for (const [state,[issue]] of Object.entries(issues)) {
    await enter(issue!);
    assert.deepEqual(await outcome(issue!),waits,state+', hidden');
  }
  await f.hide(field.id,null);
  await enter(empty);
  const asEmpty=await outcome(empty);
  for (const [state,[issue,shown,answered]] of Object.entries(issues)) {
    // Nobody could fill the field in an issue created here while it was hidden, and no source will: the source shows it again
    // empty. A round opened before that keeps the approvers it had then.
    const arrived=state==='arrived later';
    assert.deepEqual(await outcome(issue!),arrived?{...waits,closedFields:undefined}:waits,state+', shown since');
    await enter(shown!);
    assert.deepEqual(await outcome(shown!),arrived?asEmpty:waits,state+', shown');
    await response(await f.request(f.admin,'/issues/'+answered!.key,'PATCH',{extensions:{customFields:{[field.id]:allows}}}),200);
    await enter(answered!);
    assert.equal((await outcome(answered!)).closedFields,undefined,state+', then entered');
  }
  assert.equal((await outcome(before)).voted,false,'a round opened before that lets nobody in');
});

test('a rule waits for an administrator once the source has taken the value of a hidden field away',async t=>{
  const f=await closedFieldsFixture(t),performer=await f.create<CustomFieldDefinition>(f.mainPath+'/custom-fields',{name:'Исполнитель работ',kind:'user'});
  const {review,done,todo}=await publishWorkflow(f,(live,ids)=>{for (const flow of live.workflows) {
    flow.approvals=[{statusId:ids.review,name:'Приёмка',approvedStatusId:ids.done,declinedStatusId:ids.todo,approverIds:[f.member.id,f.viewer.id],exclude:[performer.id],requiredApprovals:1}];
    for (const item of flow.transitions) if (item.to===ids.done) item.conditions=[{kind:'field-value',field:f.seal.id,value:'ЗАПРЕЩЕНО',negate:true}];
  }});
  await f.hide(f.seal.id);
  await f.hide(performer.id);
  const issue=await f.create<Issue>(f.list,{title:'Принять работы'}),other=await f.create<Issue>(f.list,{title:'Отгрузить партию'});
  const refusal=await f.request(f.member,'/issues/'+other.key,'PATCH',{statusId:done});
  assert.equal((await refused(refusal)).error.code,'WORKFLOW_FIELD_CLOSED');
  await response(await f.request(f.member,'/issues/'+f.issue.key,'PATCH',{statusId:done}),200);
  await response(await f.request(f.member,'/issues/'+issue.key,'PATCH',{statusId:review}),200);
  const path='/issues/'+issue.key+'/approvals';
  const read=async(who=f.admin)=>(await response<{items:WorkflowApprovalRound[]}>(await f.request(who,path),200)).items[0]!;
  const round=await read();
  assert.deepEqual([round.approvals,round.needsApprovers,round.closedFields],[[],true,['Исполнитель работ']]);
  const name=(who:typeof f.admin,version:number)=>f.request(who,path+'/'+round.id+'/people','PUT',{approverIds:[f.member.id],version});
  const own=await name(f.member,round.version);
  assert.deepEqual([own.status,(await refused(own)).error.code],[409,'WORKFLOW_FIELD_CLOSED']);
  await response(await name(f.admin,(await read()).version),200);
  await response(await f.request(f.member,path+'/'+round.id+'/decision','POST',{decision:'decline'}),201);
  assert.equal((await response<Issue>(await f.request(f.admin,'/issues/'+issue.key),200)).statusId,todo);
});

test('a board and a transition by name tell why the source stops a transition',async t=>{
  const f=await closedFieldsFixture(t);
  const {done}=await publishWorkflow(f,(live,ids)=>{for (const flow of live.workflows) for (const item of flow.transitions)
    if (item.to===ids.done) item.conditions=[{kind:'field-value',field:f.seal.id,value:'ПЛОМБА-0001'}];});
  await f.hide(f.seal.id);
  const board=await f.create<Board>('/projects/'+f.main.id+'/boards',{name:'Отгрузки',kind:'kanban'}),path='/boards/'+board.id;
  const column=board.columns.find(({statusIds})=>statusIds.includes(done))!;
  const name=board.statuses.find(({id})=>id===done)!.name;
  for (const [who,message] of [[f.member,/администратор/u],[f.admin,/Номер пломбы/u]] as const) for (const reply of [
    await f.request(who,path+'/move','POST',{version:board.version,issueIds:[f.issue.id],columnId:column.id}),
    await f.request(who,'/issues/'+f.issue.key+'/transitions','POST',{name}),
  ]) {
    const told=await refused(reply);
    assert.deepEqual([reply.status,told.error.code],[409,'WORKFLOW_FIELD_CLOSED']);
    assert.match(told.error.message,message);
  }
  const ranked=await f.request(f.member,path+'/move','POST',{version:board.version,issueIds:[f.issue.id],columnId:board.columns[0]!.id});
  await response(ranked,200);
});
