import assert from 'node:assert/strict';
import {test} from 'node:test';
import {passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {response} from './issues-fixture';

test('disconnecting a completed transfer requires a fresh matching source inventory',async t=>{
  const f=await passFixture(t,new PassSource(1));
  await f.start();
  await f.phase('changes');
  const request=()=>f.request(f.admin,f.path+'/control','POST',{...f.selection,operation:'disconnect'});
  const mismatch=t.mock.method(f.source,'issues',async()=>({items:[sourceIssue(1),sourceIssue(2)],next:null,watermark:'new'}));
  const expectMismatch=async()=>{
    const result=await response<{error:{code:string;details:{source:number;transferred:number}}}>(await request(),409);
    assert.equal(result.error.code,'PROJECT_CUTOVER_MISMATCH');
    assert.deepEqual(result.error.details,{source:2,transferred:1});
  };
  await expectMismatch();
  assert.equal((await f.status())?.state,'running');
  await f.control('pause');
  await f.db.pool.query("UPDATE peer_project_passes SET phase='snapshot' WHERE source_site_id=$1",[f.site.id]);
  await expectMismatch();
  assert.equal((await f.status())?.state,'paused');
  mismatch.mock.restore();
  assert.equal((await request()).status,200);
  assert.equal((await f.status())?.state,'disconnected');
});
