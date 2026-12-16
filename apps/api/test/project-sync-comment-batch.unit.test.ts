import {test} from 'node:test';
import assert from 'node:assert/strict';
import {publicComments} from '../src/modules/peer-sync/providers/jira-project-details';
import type {Database} from '../src/core';
import type {ProjectSource} from '../src/modules/peer-sync/project-source';
import type {PeerTransport} from '../src/modules/peer-sync/remote-transport';

test('bulk comment visibility requires a complete response for the requested identities',async()=>{
  const ids=['31','32','33','34'];
  const values=[{id:'31'},{id:'32',visibility:{type:'role'}},{id:'33',properties:[{key:'sd.public.comment',value:{internal:true}}]}];
  let page={startAt:0,total:3,isLast:true,values};
  const transport={readPostPage:async(path:string,body:unknown)=>{
    assert.equal(path,'/comment/list?expand=properties');
    assert.deepEqual(body,{ids:[31,32,33,34]});
    return {status:200,headers:{},body:Buffer.from(JSON.stringify(page))};
  }} as PeerTransport;
  assert.deepEqual([...await publicComments(transport,ids)],['31']);
  for (const overrides of [{startAt:2},{total:4},{values:[{id:'51'},...values.slice(1)]}]) {
    page={startAt:0,total:3,isLast:true,values,...overrides};
    await assert.rejects(publicComments(transport,ids),/invalid-response/);
  }
});

test('a bulk comment omission after the issue closes preserves the receipt for manager-only access',async()=>{
  const {missingReceipts}=await import('../src/modules/peer-sync/project-detail-reading');
  const issue={id:'21',key:'SHOP-21',binding:'binding',kind:'comment' as const,localKey:'SHOP-21',issueId:'local',
    reading:'reading',withdrawing:true,cursor:null};
  const source={publicComments:async()=>new Set<string>(),readIssue:async()=>({...issue,availability:'restricted'})};
  const db={pool:{query:async()=>({rows:[{remote_id:'31',local_id:'local-comment'}]})}};
  await assert.rejects(missingReceipts(db as unknown as Database,issue,source as unknown as ProjectSource,{id:'20',key:'SHOP',name:'Warehouse'},{projectKey:'SHOP'}),/unavailable/);
});
