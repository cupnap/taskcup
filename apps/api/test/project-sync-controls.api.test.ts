import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ProjectWorker} from '../src/modules/peer-sync/project-worker';
import {passFixture,PassSource} from './fixtures/project-sync-pass';

test('project operations have durable outcomes for every pass state with online, offline and revoked origins',async t=>{
  const f=await passFixture(t,new PassSource(1));
  await f.start();
  await f.phase('changes');
  await f.app.get(ProjectWorker).onModuleDestroy();
  const destination=(await f.passRow())!.site_id;
  const mapping={statuses:{},types:{},priorities:{},people:{}};
  for (const state of ['running','paused','disconnected','failed','authorization']) {
    for (const mode of ['up','offline','revoked'] as const) {
      f.source.mode=mode;
      const remoteStatus=mode==='up'?200:mode==='offline'?503:409;
      for (const operation of ['status','passes','projects','preview','start','pause','resume','disconnect','disable-writeback','enable-writeback']) {
        await f.db.pool.query("UPDATE peer_project_passes SET state=$2,direction='inbound' WHERE site_id=$1",[destination,state]);
        const before=f.source.calls.length;
        const cutover=operation==='disconnect' && state!=='disconnected';
        const remote=['projects','preview'].includes(operation) || cutover;
        const handle=operation==='status'?'status?remoteProject='+f.selection.remoteProject:operation;
        const read=['status','passes','projects'].includes(operation);
        const post=operation==='start'?{...f.selection,mapping}:operation==='preview'?f.selection:{...f.selection,operation};
        const url=f.path+'/'+(read||['start','preview'].includes(operation)?handle:'control');
        const res=read?await f.request(f.admin,url):await f.request(f.admin,url,'POST',post);
        const description=[state,mode,operation].join(' / ');
        assert.equal(res.status,remote?remoteStatus:operation==='enable-writeback'?409:200,description);
        if (!remote) assert.equal(f.source.calls.length,before,description+' must be available locally');
        assert.equal((await f.status())?.state,operation==='pause'?'paused':operation==='disconnect' && (!cutover || mode==='up')?'disconnected':operation==='resume'?'running':state,description);
      }
    }
  }
  assert.equal((await f.rows()).length,1);
});
