import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  workflowConditionSchema,workflowPostFunctionSchema,workflowRuleFields,workflowValidatorSchema,
  type WorkflowScheme,
} from '@taskcup/shared';
import {withoutClosedInput} from '../src/modules/workflow/closed-rules';
import {mapWorkflowFields,workflowCustomFields} from '../src/modules/workflow/scheme-mapping';

const closed='0c6f7a52-4f6c-4f0e-8f5b-3b2f1f1f0a01',other='0c6f7a52-4f6c-4f0e-8f5b-3b2f1f1f0a02',todo='0c6f7a52-4f6c-4f0e-8f5b-3b2f1f1f0a03',done='0c6f7a52-4f6c-4f0e-8f5b-3b2f1f1f0a04';
const rules:Record<'conditions'|'validators'|'postFunctions',(field:string)=>{kind:string;[key:string]:unknown}[]>={
  conditions:(field:string)=>[{kind:'field-value',field,value:'X'}],
  validators:(field:string)=>[{kind:'regex',field,pattern:'.+'},{kind:'date-compare',field,operator:'after',target:{kind:'today'}},
    {kind:'date-compare',field:'dueDate',operator:'after',target:{kind:'field',field}},{kind:'user-permission',field,action:'issue.view'},{kind:'field-changed',field}],
  postFunctions:(field:string)=>[{kind:'set-field',field,value:'X'},{kind:'copy-field',field,source:'title'},{kind:'copy-field',field:'title',source:field},
    {kind:'clear-field',field},{kind:'assign',source:'field',field}],
};
const schemas={conditions:workflowConditionSchema,validators:workflowValidatorSchema,postFunctions:workflowPostFunctionSchema};
const scheme=(fields:string[]):WorkflowScheme=>({
  statuses:[{id:todo,name:'К приёмке',category:'todo',color:'#336699'},{id:done,name:'Принято',category:'done',color:'#336699'}],
  workflows:[{id:other,name:'Приёмка',typeIds:[],initialStatusId:todo,statusIds:[todo,done],transitions:[
    {from:todo,to:done,name:'Принять',requiredFields:[...fields,'dueDate'],screenFields:[...fields,'dueDate'],
      ...Object.fromEntries(Object.entries(rules).map(([key,make])=>[key,fields.flatMap(make)]))},
    {from:done,to:todo,name:'Вернуть'}],
  approvals:[{statusId:todo,name:'Согласование',approverIds:[],exclude:['authorId',...fields],approvedStatusId:done,declinedStatusId:done,
    ...fields.length===1 && {source:{kind:'field',fieldId:fields[0]}}}]}],
}) as WorkflowScheme;

const hidden=new Map([[closed,{id:closed,name:'Номер пломбы'}]]);
const naming=(rule:Parameters<typeof workflowRuleFields>[0])=>workflowRuleFields(rule).includes(closed);

test('nobody is asked for a hidden field, and every rule over it stays',()=>{
  for (const [key,schema] of Object.entries(schemas)) {
    const samples=rules[key as keyof typeof rules](closed).map(rule=>schema.parse(rule)).filter(naming);
    const named=schema.options.filter(({shape})=>'field' in shape || 'target' in shape).map(({shape})=>shape.kind.value);
    assert.deepEqual(named.filter(kind=>!samples.some(sample=>sample.kind===kind)),[],key+' without an example here');
  }
  const live=scheme([closed,other]),[flow]=withoutClosedInput(live,hidden).workflows,[edge]=flow!.transitions,[before]=live.workflows[0]!.transitions;
  assert.deepEqual([edge!.requiredFields,edge!.screenFields],[[other,'dueDate'],[other,'dueDate']]);
  assert.deepEqual([edge!.conditions,edge!.validators,flow!.approvals],[before!.conditions,before!.validators,live.workflows[0]!.approvals]);
  assert.deepEqual(edge!.postFunctions,before!.postFunctions);
});

test('a workflow without hidden fields stays as it is',()=>{
  const live=scheme([other]);
  assert.equal(withoutClosedInput(live,new Map()),live);
  assert.deepEqual(withoutClosedInput(live,hidden),live);
});

test('a copy of a workflow names its own field in every rule and approval',()=>{
  const live=scheme([closed]);
  assert.deepEqual([...workflowCustomFields(live)],[closed]);
  assert.deepEqual(mapWorkflowFields(live,id=>id===closed?other:id),scheme([other]));
});
