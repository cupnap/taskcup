import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ClickUpClient} from '../src/modules/peer-sync/providers/clickup-http';
import {clickUpWorklogs} from '../src/modules/peer-sync/providers/clickup-time';

// https://developer.clickup.com/reference/gettrackedtime lists intervals without notes;
// https://developer.clickup.com/reference/gettimeentrieswithinadaterange carries the notes.
const project={id:'9001-790',key:'PRODUCT',name:'Product'},issue={id:'86b001',key:'CU86B001-1'};
const user={id:183,username:'Alex Johnson'},start='1735725600000';
const interval=(id:string)=>({id,start,time:'60000',date_added:'1735725660000'});
const entry=(id:string,fields:object={})=>({id,user,start,duration:'60000',...fields});

async function notes(intervals:object[],entries:object[]) {
  const client={get:async(path:string)=>({data:path.endsWith('/time')?[{user,intervals}]:entries})} as unknown as ClickUpClient;
  const {items,problems=[]}=await clickUpWorklogs(client,project,issue);
  return {notes:items.map(item=>item.kind==='worklog'?[item.body.text,item.noteHidden??false]:[]),reported:problems.map(problem=>problem.reason)};
}

test('time without a readable description is reported, an empty description is an empty note',async()=>{
  assert.deepEqual(await notes([interval('318')],[entry('318')]),{notes:[['',true]],reported:['worklog-notes']});
  assert.deepEqual(await notes([interval('318')],[entry('318',{description:''})]),{notes:[['',false]],reported:[]});
});

test('equal intervals of one person get their own notes only',async()=>{
  const entries=[entry('319',{description:'Updated the list'}),entry('318',{description:'Recounted shelf 4'})];
  assert.deepEqual(await notes([interval('318'),interval('319')],entries),
    {notes:[['Recounted shelf 4',false],['Updated the list',false]],reported:[]});
  for (const strangers of [['410'],['410','411'],['410','318','411'],['410','411','412']])
    assert.deepEqual((await notes([interval('318'),interval('319')],strangers.map(id=>entry(id,{description:'Note of '+id})))).notes,
      strangers.includes('318')?[['Note of 318',false],['',true]]:[['',true],['',true]],'a note is never guessed between equal entries');
});

// The reference does not say whether a time entry keeps the id of its legacy interval.
test('an interval whose id the notes do not know takes the note of the only entry with its author, start and duration',async()=>{
  const other='2004673344540003570',note={description:'Recounted shelf 4'};
  assert.deepEqual(await notes([interval('319')],[entry(other,note)]),{notes:[['Recounted shelf 4',false]],reported:[]});
  assert.deepEqual(await notes([interval('318'),interval('319')],[entry(other,{description:'Updated the list'}),entry('318',note)]),
    {notes:[['Recounted shelf 4',false],['Updated the list',false]],reported:[]},'an entry matched by id leaves the other one alone');
  for (const different of [{user:{id:184,username:'Mira Lang'}},{start:'1735725601000'},{duration:'61000'},{user:undefined},{description:undefined}])
    assert.deepEqual(await notes([interval('319')],[entry(other,{...note,...different})]),{notes:[['',true]],reported:['worklog-notes']},JSON.stringify(different));
});
