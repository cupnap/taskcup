import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {twoWay} from './fixtures/source-writeback';
import {until} from './fixtures/webhooks';

const failing=async(f:Awaited<ReturnType<typeof twoWay>>)=>until(async()=>{
  const row=await f.issueRow();
  return row.failures>=5 && await f.reported()?row:undefined;
},'the failing write was not reported',90_000);

// Event 1: the source answers writes with 5xx for a short while (no Retry-After): five turns report the issue.
// Event 2: the source recovers. The Taskcup edit is retried on a growing schedule and reaches it without a new edit.
test('a Taskcup edit that kept failing during a short source outage reaches the source after it recovers',async t=>{
  const f=await twoWay(t);
  let down=true;
  f.source.failWrite=()=>down?new SourceFailure('retry'):undefined;
  await f.patch('/issues/SHOP-1',{title:'Правка во время сбоя'});
  const failed=await failing(f);
  assert.equal(failed.parked,false,'the issue waits for its next attempt instead of being set aside for good');
  down=false;
  await until(()=>f.source.patches.find(p=>p.title==='Правка во время сбоя'),'the edit did not reach the source after it recovered',60_000);
  const row=await until(async()=>{
    const current=await f.issueRow();
    return current.failures===0 && !await f.reported()?current:undefined;
  },'the delivered write did not clear the report',20_000);
  assert.equal(row.title,'Правка во время сбоя');
});

// Event 1: an earlier edit kept failing and was reported. Event 2: the user edits again and the very first attempt
// meets one transient 5xx. The new edit gets its own short backoff, not the long one of the failures before it.
test('a new edit after a reported failing write starts its own backoff',async t=>{
  const f=await twoWay(t);
  let down=true;
  f.source.failWrite=()=>down?new SourceFailure('retry'):undefined;
  await f.patch('/issues/SHOP-1',{title:'Первая правка'});
  await failing(f);
  down=false;
  let hits=0;
  f.source.failWrite=()=>hits++===0?new SourceFailure('retry'):undefined;
  await f.patch('/issues/SHOP-1',{title:'Вторая правка'});
  const backoff=await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{failures:number;wait:number}>(`SELECT b.sync_failures AS failures,
      extract(epoch FROM b.sync_ready_at-clock_timestamp())::float8 AS wait FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id
      JOIN peer_project_passes p ON p.site_id=b.site_id WHERE p.source_site_id=$1 AND i.number=1`,[f.site.id]);
    return hits>=1 && row && (row.failures===1 || row.failures>5)?row:undefined;
  },'the new edit did not meet its failure',60_000);
  assert.equal(backoff.failures,1,'the failures of the earlier edit do not count against the new one');
  assert.ok(backoff.wait<=2,'the new edit waits its own first delay, not '+String(backoff.wait)+' s');
  await until(()=>f.source.patches.find(p=>p.title==='Вторая правка'),'the new edit did not reach the source',90_000);
});
