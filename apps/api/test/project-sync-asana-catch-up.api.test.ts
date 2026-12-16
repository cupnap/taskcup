import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {ProjectSyncMapping,ProjectSyncPreview} from '@taskcup/shared';
import {connectAsanaProjectSource} from '../src/modules/peer-sync/providers/asana-project';
import {ProjectSourceRegistry} from '../src/modules/peer-sync/providers/project-registry';
import {PeerSyncStore,type Config,type StoredCredential,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {asanaProjectFixture,label,project,ship,sourceProject,tape,type AsanaState} from './fixtures/project-source-asana';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {issueFixture,response} from './issues-fixture';

// https://developers.asana.com/reference/gettasks: "A task is not considered modified just because another object it is associated with
// (e.g. a subtask) is modified." Subtasks outside the project and tasks that left it are not listed either, so the catch-up after an
// expired sync token cannot see them.
function expireWhileChanging(state:AsanaState) {
  state.issued.clear();
  const now=new Date().toISOString();
  const edited={...tape,name:'Buy wide tape',modified_at:now};
  state.tasks=state.tasks.map(row=>row.gid===tape.gid?edited:row.gid===ship.gid?{...ship,memberships:[],modified_at:now}:row);
  state.subtasks.set(label.gid,[edited]);
}

test('the Asana catch-up after an expired sync token asks for a full snapshot when it ends',async t=>{
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const fixture=await asanaProjectFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:fixture.base,provider:'asana',version:1,available:true,oauthPeerId:null};
  const source=await connectAsanaProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token:'fixture-token'},new AbortController().signal);
  const context={projectKey:sourceProject.key};
  const snapshot=await source.issues(sourceProject,{watermark:null,page:null},context);
  expireWhileChanging(fixture.state);
  fixture.state.maxPage=1;
  const pages=[];
  let cursor={watermark:snapshot.watermark,page:null as string|null};
  for (let call=0;call<10;call++) {
    const page=await source.changes(sourceProject,cursor,context);
    pages.push({next:page.next,snapshotDue:page.snapshotDue??false});
    cursor={watermark:page.watermark,page:page.next};
    if (page.next===null) break;
  }
  assert.deepEqual(pages.at(-1),{next:null,snapshotDue:true},'the last catch-up page must ask for a full snapshot');
});

test('a transfer whose Asana sync token expired brings a subtask edit and a task that left the project right after the catch-up',async t=>{
  withWebhookEnv(t);
  const fixture=await asanaProjectFixture(t);
  const connect=ProjectSourceRegistry.prototype.connect;
  t.mock.method(ProjectSourceRegistry.prototype,'connect',function(this:ProjectSourceRegistry,site:SyncSite,config:Config,
    credential:StoredCredential|undefined,signal:AbortSignal) {
    return connect.call(this,{...site,baseUrl:fixture.base},config,credential,signal);
  });
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',{provider:'asana',name:'Asana',baseUrl:'https://app.asana.com'}),201);
  const path=sites+'/'+site.id;
  await response(await f.request(f.admin,path+'/sync','PUT',{version:0,enabled:false,actorId:null,syncComments:false,syncAttachments:false,
    syncWorklogs:false,statuses:[],credential:{kind:'token',token:'fixture-token'}}),200);
  const action=path+'/project-sync',selection={remoteProject:project.gid};
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,action+'/preview','POST',selection),200);
  const mapping:ProjectSyncMapping={statuses:{},types:{},priorities:{},people:{}};
  for (const value of preview.options.priorities) {
    const match=value.suggested??preview.targets.priorities[0]?.id;
    if (match) mapping.priorities[value.id]=match;
  }
  await response(await f.request(f.admin,action+'/start','POST',{...selection,confirmUnrestricted:true,mapping}),200);
  const settled=()=>until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{site:string}>(`SELECT p.site_id AS site FROM peer_project_passes p WHERE p.source_site_id=$1
      AND p.phase='changes' AND p.state='running' AND p.lease IS NULL AND p.ready_at>clock_timestamp()+interval '10 seconds'`,[site.id]);
    return row;
  },'the Asana project must finish its transfer',30_000);
  const {site:target}=await settled();
  expireWhileChanging(fixture.state);
  const caughtUp=Date.now();
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=statement_timestamp() WHERE source_site_id=$1',[site.id]);
  const state=async()=>(await f.db.pool.query<{tape:string|null;ship:string|null}>(`SELECT
    (SELECT i.title FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id WHERE b.site_id=$1 AND b.remote_id=$2) AS tape,
    (SELECT b.state FROM peer_sync_bindings b WHERE b.site_id=$1 AND b.remote_id=$3) AS ship`,[target,tape.gid,ship.gid])).rows[0]!;
  const result=await until(async()=>{
    const row=await state();
    return row.tape==='Buy wide tape' && row.ship==='remote-unavailable'?row:undefined;
  },'the changes the catch-up cannot see must arrive',25_000).catch(state);
  t.diagnostic('after '+String(Math.round((Date.now()-caughtUp)/1000))+' s: '+JSON.stringify(result));
  assert.deepEqual(result,{tape:'Buy wide tape',ship:'remote-unavailable'});
});
