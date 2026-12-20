import assert from 'node:assert/strict';
import {refill,upgrade} from './fixtures/project-recovery';
import {test} from 'node:test';
import {peerFixedSiteBases,sourceWritebackProviders} from '@taskcup/shared';
import type {ProjectSource} from '../src/modules/peer-sync/project-source';
import {ProjectSourceRegistry} from '../src/modules/peer-sync/providers/project-registry';
import {PeerSyncStore} from '../src/modules/peer-sync/sync-store';
import {passFixture} from './fixtures/project-sync-pass';
import {response} from './issues-fixture';
import {gate} from './fixtures/peer-sync-sites';
import {withWebhookEnv} from './fixtures/webhooks';
import {detailFixture,revised} from './fixtures/project-source-details';
import {apiKey} from './fixtures/project-source-trello';

for (const provider of sourceWritebackProviders) test(provider+' imports, recovers edited comments and withdraws deletions with source writeback',async t=>{
  withWebhookEnv(t);
  const [baseUrl,remoteProject,token,edit,remove]=await detailFixture(t,provider);
  const source={} as ProjectSource;
  const credential={kind:'token' as const,token,...provider==='trello'&&{apiKey}};
  const f=await passFixture(t,source,{provider,name:'Warehouse',remoteProject,credential,
    baseUrl:provider==='asana'||provider==='clickup'?peerFixedSiteBases[provider]:'https://warehouse.example'});
  const config=await f.app.get(PeerSyncStore).configuration(f.db.pool,f.site.id);
  const adapter=await f.app.get(ProjectSourceRegistry).connect({id:f.site.id,projectId:f.main.id,baseUrl,provider,version:1,
    available:true,oauthPeerId:null},config!,credential,new AbortController().signal);
  assert.equal(adapter.capabilities.writeBack,'source');
  // Keep the first snapshot behind the direction change. The HTTP fixtures model read endpoints only.
  const release=gate();
  t.after(release.resolve);
  Object.assign(source,adapter,{checkWriteAccess:async()=>{},issues:async(...args:Parameters<ProjectSource['issues']>)=>{
    await release.promise;
    return adapter.issues(...args);
  }});
  await response(await f.request(f.admin,f.path+'/start','POST',{remoteProject,confirmUnrestricted:true,
    mapping:{types:{},statuses:{},priorities:{},people:{}}}),200);
  assert.equal((await f.control('enable-writeback')).pass?.direction,'both');
  release.resolve();
  await f.idle();
  const {rows}=await f.db.pool.query(`SELECT DISTINCT kind FROM peer_sync_items r JOIN peer_sync_bindings b ON b.id=r.binding_id
    WHERE r.origin='remote' AND CASE r.kind
      WHEN 'comment' THEN EXISTS(SELECT FROM issue_comments WHERE issue_id=b.issue_id AND id=r.local_id)
      WHEN 'attachment' THEN EXISTS(SELECT FROM issue_attachments WHERE issue_id=b.issue_id AND id=r.local_id)
      WHEN 'worklog' THEN EXISTS(SELECT FROM worklog_entries WHERE issue_id=b.issue_id AND id=r.local_id AND seconds>0)
    END ORDER BY kind`);
  const tracksTime=['asana','clickup','gitlab','redmine','youtrack'].includes(provider);
  assert.deepEqual(rows.map(row=>row.kind),[...provider==='github'?[]:['attachment'],'comment',...tracksTime?['worklog']:[]]);

  // Simulate 1.3 saving the new issue revision during writeback without reading the edited comment.
  const snapshot=async()=>{
    await f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=now()');
    await f.wake();
    await f.idle();
  };
  const visible=async()=>(await f.db.pool.query(`SELECT id,body FROM issue_comments WHERE visibility_kind='public' AND body LIKE $1`,['%'+revised+'%'])).rows;
  const previous=await f.db.pool.query("SELECT id,body,body_doc,body_version FROM issue_comments WHERE visibility_kind='public'");
  const receipts=await f.db.pool.query("SELECT local_id,project_hash,project_version FROM peer_sync_items WHERE kind='comment'");
  edit();
  await snapshot();
  const updated=await visible();
  assert.equal(updated.length,1,'an edit with the same comment count must reach the existing comment');
  const original=previous.rows.find(r=>r.id===updated[0]!.id);
  assert.ok(original);
  await f.control('disable-writeback');
  await f.idle();
  await f.control('pause');
  await f.db.pool.query('UPDATE issue_comments SET body=$2,body_doc=$3,body_version=$4 WHERE id=$1',
    [original.id,original.body,original.body_doc,original.body_version]);
  const receipt=receipts.rows.find(r=>r.local_id===original.id)!;
  await f.db.pool.query('UPDATE peer_sync_items SET project_hash=$2,project_version=$3 WHERE local_id=$1',
    [original.id,receipt.project_hash,receipt.project_version]);
  await f.db.pool.query(await upgrade());
  await f.control('resume');
  await f.idle();
  for (let i=0;i<3 && !(await visible()).length;i++) {
    await refill(f);
    await f.wake();
    await f.idle();
  }
  assert.deepEqual(await visible(),updated,'upgrade repairs a missed edit even after disabling writeback');
  await f.control('enable-writeback');
  await f.idle();
  remove();
  await snapshot();
  assert.equal((await visible()).length,0);
  assert.equal((await f.db.pool.query('SELECT FROM peer_sync_items WHERE local_id=$1',[original.id])).rowCount,0);
});
