import assert from 'node:assert/strict';
import {test} from 'node:test';
import {previewProject} from '../src/modules/peer-sync/project-preview';
import {origin,PassSource} from './fixtures/project-sync-pass';

test('a project source advertises its environment before any issue is written',async()=>{
  const source=Object.assign(new PassSource(0),{
    capabilities:{changes:'cursor' as const,webhooks:false,writeBack:false,environment:['versions' as const]},
    environment:async()=>({versions:[{id:'12',name:'Winter',released:true,archived:false}]}),
  });
  const result=await previewProject(source,origin,[],false);
  assert.equal(result.counts.versions,1);
});

test('preview shows unused definitions, counts populated fields and excludes inaccessible issues from history',async()=>{
  const source=Object.assign(new PassSource(0),{
    environment:async()=>({fields:[{id:'slot',name:'Slot',kind:'text' as const,global:false},{id:'empty',name:'Slot',kind:'unknown' as const,global:false}],
      statuses:[{id:'unused',name:'Review',category:'todo' as const}]}),
    issues:async()=>({items:[{...new PassSource().issue(1),environment:{fields:{slot:'Winter'}}},
      {id:'hidden',key:'SHOP-2',availability:'restricted' as const}],next:null,watermark:null}),
    history:async(_project:unknown,ids:{id:string}[])=>{
      assert.deepEqual(ids.map(i=>i.id),['30001']);
      return {items:[{id:'first',issueId:'30001',author:null,created:'2020-01-02T00:00:00Z',changes:[{field:'title',from:'A',to:'B'}]}],next:null};
    },
  });
  const result=await previewProject(source,origin,[],false);
  assert.ok(result.options.statuses.some(option=>option.id==='unused'));
  assert.equal(result.counts.history,1);
  assert.deepEqual(result.fields?.map(field=>[field.id,field.used]),[['slot',1],['empty',0]]);
});

test('a recognized service field has no unsupported plugin warning',async()=>{
  const source=Object.assign(new PassSource(0),{environment:async()=>({fields:[
    {id:'iteration',name:'Iteration',kind:'unknown' as const,service:'sprint' as const,global:false},
  ]})});
  const result=await previewProject(source,origin,[],false);
  assert.equal(result.fields?.[0]?.action,'service');
  assert.equal(result.fields?.[0]?.reason,undefined);
});

test('preview forgets change counts and authors withdrawn on the last page',async()=>{
  const source=Object.assign(new PassSource(1),{history:async(_project:unknown,_issues:unknown,cursor:string|null)=>cursor?
    {items:[],next:null,visibleFields:{'30001':['summary']}}:
    {items:[{id:'rev',issueId:'30001',author:{id:'hidden',name:'Former reviewer',active:false},created:'2020-03-01T10:00:00Z',
      changes:[{field:'restricted',from:'A',to:'B'}]}],next:'second'}});
  const result=await previewProject(source,origin,[],false);
  assert.equal(result.counts.history,0);
  assert.ok(!result.options.people.some(item=>item.id==='hidden'));
});

test('status suggestions respect source category even when display names coincide',async()=>{
  const source=Object.assign(new PassSource(0),{environment:async()=>({statuses:[{id:'d',name:'Review',category:'done' as const}]})});
  const result=await previewProject(source,origin,[{id:'Review',name:'Review',kind:'statuses',category:'todo'}],false);
  assert.equal(result.options.statuses[0]?.suggested,null);
});
