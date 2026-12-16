import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ProjectWorker} from '../src/modules/peer-sync/project-worker';
import {origin,passFixture,PassSource} from './fixtures/project-sync-pass';

test('local passes show snapshot progress from scanned issues and the preview total',async t=>{
  const f=await passFixture(t,new PassSource(3));
  await f.app.get(ProjectWorker).onModuleDestroy();
  const preview=await (await f.request(f.admin,f.path+'/preview','POST',f.selection)).json();
  const started=await f.request(f.admin,f.path+'/start','POST',{...f.selection,snapshotTotal:preview.counts.issues,
    mapping:{types:{},statuses:{},priorities:{},people:{}}});
  assert.equal(started.status,200,await started.text());
  const destination=(await f.passRow())!.site_id;
  // The lifetime write counter includes links and earlier scans. A restarted scan ignores old pages.
  await f.db.pool.query(`UPDATE peer_project_passes SET processed=12,checkpoint='{"page":"2","watermark":null,"snapshotPage":1}'
    WHERE site_id=$1`,[destination]);
  await f.db.pool.query(`INSERT INTO peer_project_snapshot_pages(site_id,page,members)
    VALUES ($1,0,'{30001,30002}'),($1,1,'{30003}')`,[destination]);
  f.source.mode='offline';
  const list=await f.request(f.admin,f.path+'/passes');
  assert.equal(list.status,200);
  assert.deepEqual((await list.json()).items,[{...origin,state:'running',phase:'snapshot',scanned:2,snapshotTotal:3}]);
});
