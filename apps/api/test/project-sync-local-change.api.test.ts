import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ProjectWorker} from '../src/modules/peer-sync/project-worker';
import {passFixture,PassSource} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

test('a local issue edit appears as a divergence even while the incoming source is offline',async t=>{
  const f=await passFixture(t,new PassSource(1));
  await f.start();
  await f.phase('changes');
  await f.app.get(ProjectWorker).onModuleDestroy();
  f.source.mode='offline';
  const edit=await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Сохранить отгрузку'});
  assert.equal(edit.status,200);
  await until(async()=>(await f.status())?.problems.find(p=>p.reason==='conflict'&&p.count===1),
    'an incoming-only pair should report its local edit before the next remote change',8000);
});
