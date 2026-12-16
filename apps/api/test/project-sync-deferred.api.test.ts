import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {SourceIssueIdentity,SourceProject} from '../src/modules/peer-sync/project-source';
import {passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

test('a child whose visibility changed while its parent was missing is never published from cached text',async t=>{
  class SecuredSource extends PassSource {
    async readIssue(_project:SourceProject,child:SourceIssueIdentity) {return {...child,availability:'restricted' as const};}
  }
  const source=new SecuredSource(2,1);
  source.issue=n=>{
    const row=sourceIssue(n);
    if(n===1) Object.assign(row,{type:{id:'st',name:'Sub-task'},parent:{id:sourceIssue(2).id,key:sourceIssue(2).key}});
    return row;
  };
  const f=await passFixture(t,source);
  await f.start();
  await f.phase('changes');
  assert.deepEqual((await f.rows()).map(row=>row.number),[2],'stale deferred text must never be copied');
  await until(async()=>(await f.status())?.problems.find(p=>p.reason==='restricted'),'missing restriction report',8000);
});
