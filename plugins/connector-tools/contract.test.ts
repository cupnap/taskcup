import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { actionRequest, hookEvents, hookRecords, verifyHook } from './contract.ts';

const projectId='5d266951-81db-48d5-94d5-c01231b308dc';
const issue={kind:'issue',id:'6fafd7c1-6be8-4a9e-9499-dddb1385e821',key:'SHIP-25',projectId};
const envelope={version:1,id:'4e61f711-3079-46cf-a705-7ad582cf6cdf',time:'2026-11-30T13:20:00.000Z',actor:null};

test('connector actions preserve cursor, rich text versions and UTF-8 without widening their Taskcup API paths',()=>{
  assert.deepEqual(actionRequest('createIssue',{projectId,title:'Приёмка 3-й партии',description:''}),{
    method:'POST',path:'/api/projects/'+projectId+'/issues',body:{title:'Приёмка 3-й партии',description:''},
  });
  assert.deepEqual(actionRequest('updateIssue',{issueKey:'ship-25',description:'',descriptionVersion:4}),{
    method:'PATCH',path:'/api/issues/SHIP-25',body:{description:'',descriptionVersion:4},
  });
  assert.throws(()=>actionRequest('updateIssue',{issueKey:'SHIP-25',description:'Текст'}),/version/i);
  assert.deepEqual(actionRequest('addComment',{issueKey:'SHIP-25',body:'Отмечено на складе'}),{
    method:'POST',path:'/api/issues/SHIP-25/comments',body:{body:'Отмечено на складе'},
  });
  assert.deepEqual(actionRequest('transitionIssue',{issueKey:'SHIP-25',statusId:projectId}),{
    method:'PATCH',path:'/api/issues/SHIP-25',body:{statusId:projectId},
  });
  assert.deepEqual(actionRequest('searchIssues',{q:'summary ~ "Май & июнь"',cursor:'page_2'}),{
    method:'GET',path:'/api/query/search',query:{q:'summary ~ "Май & июнь"',cursor:'page_2'},
  });
  assert.throws(()=>actionRequest('getIssue',{issueKey:'../admin'}),/key/i);
});

test('webhook signatures verify exact UTF-8 bytes and transition/version triggers filter batched objects',()=>{
  const event={...envelope,event:'issue.updated',objects:[
    {...issue,fields:{title:'Проверено'},changes:[{field:'title',before:'Товар',after:'Проверено'}]},
    {...issue,key:'SHIP-26',changes:[{field:'statusId',before:'a',after:'b'}]},
    {...issue,key:'SHIP-27',changes:[{field:'statusId',before:'b',after:'b'}]},
  ]};
  const raw=Buffer.from(JSON.stringify(event));
  const secret='test-secret';
  const seconds=Date.parse(envelope.time)/1000;
  const signature='t='+seconds+',v1='+createHmac('sha256',secret).update(seconds+'.').update(raw).digest('hex');
  const seen={};
  assert.equal(verifyHook(raw,signature,secret,seen,seconds),true);
  assert.equal(verifyHook(raw,signature+',v1='+'0'.repeat(64),secret,seen,seconds+300),false);
  assert.equal(verifyHook(Buffer.from(raw.toString().replace('Проверено','Изменено')),signature,secret,{},seconds),false);
  assert.equal(verifyHook(raw,signature,secret,{},seconds+301),false);
  assert.equal(verifyHook(raw,signature,'other-secret',{},seconds),false);
  const fresh='t='+(seconds+301)+',v1='+createHmac('sha256',secret).update((seconds+301)+'.').update(raw).digest('hex');
  assert.equal(verifyHook(raw,fresh,secret,seen,seconds+301),true);
  assert.equal(Object.keys(seen).length,1);
  assert.deepEqual(hookRecords('issueTransitioned',event).map(item=>item.object.key),['SHIP-26']);
  assert.equal(hookRecords('issueUpdated',event).length,3);
  assert.equal(hookRecords('commentAdded',event).length,0);
  const release={kind:'release',id:issue.id,projectId};
  assert.deepEqual(hookEvents('versionCreated'),['releases.changed']);
  assert.deepEqual(hookRecords('versionCreated',{...envelope,event:'releases.changed',objects:[
    {...release,operation:'update'},{...release,operation:'create'},
  ]}).map(item=>item.object.operation),['create']);
});
