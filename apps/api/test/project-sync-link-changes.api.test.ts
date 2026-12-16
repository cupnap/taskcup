import assert from 'node:assert/strict';
import {test} from 'node:test';
import {passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

test('a later source revision removes its imported link and preserves an independently created Taskcup link',async t=>{
  const source=new PassSource(3),other=sourceIssue(2);
  source.issue=number=>{
    const row=sourceIssue(number);
    if(number===1) row.links=[{type:{id:'10',name:'Blocks'},inward:false,other:{id:other.id,key:other.key}}];
    return row;
  };
  const f=await passFixture(t,source);
  await f.start();
  await f.phase('changes');
  const links=async()=>(await f.db.pool.query<{kind:string}>(`SELECT l.kind FROM issue_links l JOIN issues a ON a.id=l.source_id
    JOIN projects p ON p.id=a.project_id WHERE p.key='SHOP' ORDER BY l.kind`)).rows.map(x=>x.kind);
  assert.deepEqual(await links(),['blocks']);
  assert.equal((await f.request(f.admin,'/issues/SHOP-1/links','POST',{type:'relates',targetKey:'SHOP-3'})).status,201);
  source.changeItems=[{...sourceIssue(1),updated:'2024-01-03T08:13:00Z'}];
  await f.wake();
  await until(async()=>!(await links()).includes('blocks')||undefined,'removed source link remains in Taskcup',9000);
  assert.deepEqual(await links(),['relates']);
});
