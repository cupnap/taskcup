import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {SourceEnvironment,SourceField} from '../src/modules/peer-sync/project-environment';
import {changesUnchangedIssues,settleEnvironment} from '../src/modules/peer-sync/project-environment-continuity';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {endsPage,renderWithinBudget} from '../src/modules/peer-sync/providers/record-budget';
import {observePause} from '../src/modules/peer-sync/providers/source-pause';

const field=(id:string,container:string,more:Partial<SourceField>={}):SourceField=>({id,name:id,kind:'number',global:false,container,...more});
const sprint=(id:string,container:string,more:Partial<SourceField>={})=>field(id,container,{kind:'single',service:'sprint',...more});
const january={id:'january',name:'January',state:'active' as const};

test('a field the source closed stays closed while the source cannot list its fields',()=>{
  const previous:SourceEnvironment={fields:[field('estimate','plan'),field('salary','plan',{readable:false})]};
  const next=settleEnvironment(previous,{fields:[],incomplete:[{name:'Plans'}]});
  assert.deepEqual(next.fields,[field('estimate','plan',{unread:true}),field('salary','plan',{readable:false})]);
  assert.equal(changesUnchangedIssues(previous,next),false);
});

test('a container read in full loses the fields it no longer shows although another one could not be read',()=>{
  const previous:SourceEnvironment={fields:[field('estimate','plan'),field('size','plan'),field('weight','delivery')]};
  const next=settleEnvironment(previous,{fields:[field('estimate','plan')],incomplete:[{name:'Plans'}]});
  assert.deepEqual(next.fields?.map(row=>[row.id,row.unread]),[['estimate',undefined],['weight',true]]);
  const gone=settleEnvironment(previous,{fields:[field('estimate','plan')],incomplete:[{id:'plan',name:'Plan'}]});
  assert.deepEqual(gone.fields?.map(row=>[row.id,row.unread]),[['estimate',undefined],['size',true]],'the list of containers was read: Delivery is gone');
});

test('a board that could not be read keeps only sprints: a field that left the list is not kept for it',()=>{
  const previous:SourceEnvironment={fields:[field('estimate','plan'),field('size','delivery')]};
  const next=settleEnvironment(previous,{fields:[field('estimate','plan')],incomplete:[{name:'Boards',sprints:true}]});
  assert.deepEqual(next.fields?.map(row=>[row.id,row.unread]),[['estimate',undefined]]);
});

test('a page that ends at a refused request waits as long as the source asked, and one that ends at another failure does not',async()=>{
  const waits=async(error:unknown)=>{
    let waited=0;
    const ended=await observePause(async()=>endsPage(error),async ms=>{waited=ms;});
    return [ended,waited>5000];
  };
  assert.deepEqual(await waits(new SourceFailure('retry',7000)),[true,true]);
  assert.deepEqual(await waits(new SourceFailure('retry')),[true,false]);
  assert.deepEqual(await waits(new SourceFailure('authorization',7000)),[false,false]);
});

test('a field read before its container was remembered is not taken for a closed one while a part of the source cannot be read',()=>{
  const previous:SourceEnvironment={fields:[{id:'estimate',name:'estimate',kind:'number',global:false}]};
  const next=settleEnvironment(previous,{fields:[field('size','plan')],incomplete:[{id:'delivery',name:'Delivery'}]});
  assert.deepEqual(next.fields?.map(row=>[row.id,row.unread]),[['size',undefined],['estimate',true]]);
});

test('sprints wait for a second reading when the field they come from leaves the list, and not when the source closes it',()=>{
  const previous:SourceEnvironment={fields:[sprint('iteration','plan')],sprints:[january]},open=new Set<string>();
  const wave:SourceEnvironment={fields:[sprint('wave','delivery')],sprints:[{...january,id:'other'}]};
  const roles=({fields,sprints}:SourceEnvironment)=>[fields?.map(row=>[row.id,row.service]),sprints?.map(row=>row.id)];
  const first=settleEnvironment(previous,wave,{withdrawn:open});
  assert.deepEqual(roles(first),[[['wave',undefined],['iteration','sprint']],['january']],'no other field takes the place yet');
  assert.deepEqual(roles(settleEnvironment(first,wave,{withdrawn:new Set(['iteration'])})),[[['wave','sprint']],['other']]);
  assert.equal(changesUnchangedIssues(first,settleEnvironment(first,previous,{withdrawn:open})),true,'what changed meanwhile is read again');
  const closed=settleEnvironment(previous,{fields:[field('iteration','plan',{readable:false})]},{withdrawn:open});
  assert.deepEqual(closed.fields,[sprint('iteration','plan',{kind:'number',readable:false})]);
});

test('a field that is open again or new brings its values without a change of the issues',()=>{
  const previous:SourceEnvironment={fields:[field('estimate','plan')]};
  assert.equal(changesUnchangedIssues(previous,{fields:[field('estimate','plan'),field('size','plan')]}),true);
  assert.equal(changesUnchangedIssues(previous,previous),false);
});

test('sprints do not move to another container while the one they come from cannot be read',()=>{
  const previous:SourceEnvironment={fields:[sprint('iteration','plan'),field('wave','delivery',{kind:'single'})],sprints:[january]};
  const next=settleEnvironment(previous,{fields:[sprint('wave','delivery')],sprints:[{...january,id:'other'}],incomplete:[{name:'Plans'}]});
  assert.deepEqual([next.fields?.map(row=>[row.id,row.service]),next.sprints],[[['wave',undefined],['iteration','sprint']],[january]]);
  const back=settleEnvironment(next,{fields:[sprint('iteration','plan'),field('wave','delivery',{kind:'single'})],sprints:[january]});
  assert.equal(changesUnchangedIssues(next,back),true,'what could not be read is read again for every issue');
});

test('a source that asks to wait after some records ends the page there, and before any record fails the read',async()=>{
  const wait=new SourceFailure('retry',60_000);
  const render=(limit:number)=>(rows:number[])=>rows[0]!>limit?Promise.reject(wait):Promise.resolve({items:rows,problems:[]});
  assert.deepEqual(await renderWithinBudget([1,2,3,4,5],2,render(2)),{items:[1,2],problems:[],consumed:2});
  await assert.rejects(renderWithinBudget([1,2,3],2,render(0)),error=>error===wait);
  await assert.rejects(renderWithinBudget([1,2,3],2,rows=>rows[0]===1?render(2)(rows):Promise.reject(new SourceFailure('authorization'))),
    error=>error instanceof SourceFailure && error.reason==='authorization');
});
