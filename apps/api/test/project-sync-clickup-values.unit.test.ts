import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {SourceEnvironment} from '../src/modules/peer-sync/project-environment';
import {clickUpFieldValues} from '../src/modules/peer-sync/providers/clickup-environment';
import {readTask,renderTask} from '../src/modules/peer-sync/providers/clickup-tasks';
import {bulkTask,remoteProject} from './fixtures/project-source-clickup';

// https://developer.clickup.com/docs/customfields: a drop_down value on a task is the orderindex of the chosen option.
// Deleting an option leaves a gap in the remaining orderindex values.
const fieldId='c2b8d5b6-6a83-4b5c-8ef4-0d6d2a1f9e10';
const options=[
  {id:'0f52b1a5-1b4b-47a4-9b36-1a0d4b1f8a01',name:'Staging',color:'#04A9F4',orderindex:0},
  {id:'7a1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d11',name:'Canary',color:'#2ecd6f',orderindex:2},
  {id:'9b1d2c3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e',name:'Production',color:'#3397dd',orderindex:3},
];
const environment:SourceEnvironment={fields:[{id:fieldId,name:'Environment',kind:'single',global:false,
  options:options.map(({id,name})=>({id,name}))}]};
const taskField=(value:unknown)=>({id:fieldId,name:'Environment',type:'drop_down',type_config:{default:0,placeholder:null,options},
  date_created:'1566400407303',hide_from_guests:false,value,required:false});

test('a ClickUp drop_down value picks the option with that orderindex when earlier options were deleted',()=>{
  assert.deepEqual(clickUpFieldValues([taskField(2)],environment)[fieldId],{id:options[1]!.id,name:'Canary'});
  assert.deepEqual(clickUpFieldValues([taskField(3)],environment)[fieldId],{id:options[2]!.id,name:'Production'});
  assert.deepEqual(clickUpFieldValues([taskField(0)],environment)[fieldId],{id:options[0]!.id,name:'Staging'});
});

test('a ClickUp drop_down orderindex that matches no option is left out instead of taking a neighbour',()=>{
  assert.equal(fieldId in clickUpFieldValues([taskField(1)],environment),false);
});

// https://developer.clickup.com/docs/general-time: a due date without a time is stored at 4 am in the local time zone of the
// person who set it, so in Singapore (UTC+8) 11 March is 2026-03-10T20:00Z and in New York (UTC-4) it is 2026-03-11T08:00Z.
test('a ClickUp due date without a time keeps the day it was set for in any time zone',()=>{
  const due=(at:string,timed:boolean)=>{
    const issue=renderTask(readTask({...bulkTask(1,false).full,due_date:String(Date.parse(at)),due_date_time:timed}),
      {id:remoteProject,key:'PRODUCT',name:'Product'},{projectKey:'PRODUCT'});
    return issue.availability==='available'?issue.dueDate:undefined;
  };
  assert.equal(due('2026-03-10T20:00:00Z',false),'2026-03-11');
  assert.equal(due('2026-03-11T08:00:00Z',false),'2026-03-11');
  assert.equal(due('2026-03-11T14:00:00Z',false),'2026-03-11','Honolulu, UTC-10');
  assert.equal(due('2026-03-10T15:00:00Z',false),'2026-03-11','Nuku\'alofa, UTC+13');
  assert.equal(due('2026-03-11T12:00:00Z',false),'2026-03-11','a date written by Taskcup at noon UTC');
  assert.equal(due('2026-03-10T20:00:00Z',true),'2026-03-10','a due time stays on its UTC day');
});
