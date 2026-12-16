import {issueFixture,response} from './issues-fixture';
import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {randomUUID} from 'node:crypto';
import {JiraOAuth} from '../src/modules/peer-sync/jira-oauth';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {exchangeFixture} from './fixtures/jira-project-exchange';
import {issue,project} from './fixtures/project-source-jira';
import type {ProjectSyncPreview,ProjectSyncStatus} from '@taskcup/shared';

async function setup(t:TestContext) {
  withWebhookEnv(t);
  const remote=await exchangeFixture(t);
  const f=await issueFixture(t);
  t.mock.method(f.app.get(JiraOAuth),'cloudOrigin',()=>remote.base);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',{provider:'jira-cloud',name:'Warehouse',baseUrl:remote.origin}),201);
  const path=sites+'/'+site.id;
  const settings={enabled:false,version:0,syncComments:false,syncAttachments:false,statuses:[],actorId:null};
  return {f,remote,site,path,settings};
}

test('https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/ grants a read-only project transfer without write consent',async t=>{
  const {f,remote,path,settings}=await setup(t);
  const config=await response<{version:number}>(await f.request(f.admin,path+'/sync','PUT',{...settings,
    credential:{kind:'jira-oauth',clientId:'warehouse-app',clientSecret:'fixture-secret'}}),200);
  const authorization=await response<{url:string}>(await f.request(f.admin,path+'/sync/authorize','POST',{version:config.version}),201);
  const url=new URL(authorization.url);
  assert.deepEqual(url.searchParams.get('scope')?.split(' ').sort(),['offline_access','read:board-scope.admin:jira-software',
    'read:board-scope:jira-software','read:jira-work','read:project:jira','read:sprint:jira-software']);
  const callback=await fetch(f.base+'/peer-sync/oauth/callback?'+new URLSearchParams({state:url.searchParams.get('state')!,code:'read-only-code'}),
    {headers:{cookie:f.admin.cookie},redirect:'manual'});
  assert.equal(callback.status,303);
  const result=await until(async()=>{
    const s=await response<{configuration:{authorization:string}}>(await f.request(f.admin,path+'/sync'),200);
    return s.configuration.authorization==='pending'?undefined:s.configuration.authorization;
  },'grant exchange did not settle',15_000);
  assert.equal(result,'configured','a transfer must accept read-only resources');
  assert.equal(remote.state.resources,1);
  const page=await response<{items:{key:string}[]}>(await f.request(f.admin,path+'/project-sync/projects'),200);
  assert.deepEqual(page.items.map(v=>v.key),[project.key]);
});

test('the imported Jira pair publishes once, fences an in-flight write, and shares its baseline with the project pass',async t=>{
  const {f,remote,path,settings,site}=await setup(t);
  const credential={kind:'token',token:'read-project',email:'connector@example.test',cloudId:remote.tenant};
  await response(await f.request(f.admin,path+'/sync','PUT',{...settings,credential}),200);
  const action=path+'/project-sync',selection={remoteProject:project.id};
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,action+'/preview','POST',selection),200);
  const mapping={statuses:{},types:Object.fromEntries(preview.options.types.map(x=>[x.id,x.suggested??preview.targets.types[0]!.id])),priorities:{},people:{}};
  const started=await response<ProjectSyncStatus>(await f.request(f.admin,action+'/start','POST',{...selection,mapping}),200);
  const projectId=started.pass!.projectId;
  const {pair,dest}=await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{pair:string;dest:string}>(`SELECT b.id AS pair,b.site_id AS dest FROM peer_sync_bindings b
      JOIN peer_project_passes p ON p.site_id=b.site_id WHERE p.source_site_id=$1 AND b.remote_id=$2 AND p.phase='changes'`,[site.id,issue.id]);
    return row;
  },'initial transfer did not create its pair',20_000);
  const sync='/projects/'+projectId+'/peer-sites/'+dest+'/sync';
  const {rows:[account]}=await f.db.pool.query<{id:string}>(`INSERT INTO users(name,email,service_account) VALUES('Warehouse exchange',$1,true) RETURNING id`,
    [randomUUID()+'@example.test']);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[projectId,account!.id]);
  await response(await f.request(f.admin,sync,'PUT',{...settings,version:1,enabled:true,actorId:account!.id,
    credential:{...credential,token:'write-pairs'}}),200);
  const outside=await f.request(f.admin,action+'/control','POST',{...selection,operation:'enable-writeback'});
  assert.equal(outside.status,409,'pair configuration must include the imported project');
  await response(await f.request(f.admin,sync,'PUT',{...settings,version:2,enabled:true,actorId:account!.id,remoteProjects:[project.id],
    credential:{...credential,token:'write-pairs'}}),200);
  const edit='Updated locally before reverse consent';
  await response(await f.request(f.admin,'/issues/'+issue.key,'PATCH',{title:edit}),200);
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE site_id=$1',[dest]);
  await until(async()=>{
    const result=await response<ProjectSyncStatus>(await f.request(f.admin,action+'/status?remoteProject='+project.id),200);
    return result.pass?.problems.some(p=>p.reason==='conflict')||undefined;
  },'the incoming pass must observe the divergent local title before reverse consent',15_000);
  assert.equal(remote.state.summary,'Count warehouse stock');
  assert.deepEqual(remote.state.puts,[]);
  let entered=false,released=false;
  let releasePut=()=>{};
  const gate=new Promise<void>(resolve=>{releasePut=resolve;});
  t.after(()=>releasePut());
  remote.state.beforePut=async()=>{entered=true;await gate;released=true;};
  await response(await f.request(f.admin,action+'/control','POST',{...selection,operation:'enable-writeback'}),200);
  await until(async()=>entered||undefined,'Jira did not receive the outbound request');
  const disabled=await f.request(f.admin,action+'/control','POST',{...selection,operation:'disable-writeback'});
  assert.equal(disabled.status,409);
  assert.equal((await disabled.json()).error.code,'PROJECT_WRITEBACK_IN_FLIGHT');
  assert.equal(released,false);
  releasePut();
  await until(async()=>{
    const local=await response<{title:string}>(await f.request(f.admin,'/issues/'+issue.key),200);
    assert.equal(local.title,edit,'first reconciliation must preserve the edit published from the existing pair');
    return remote.state.summary===edit||undefined;
  },'existing pair did not publish the pending local edit',15_000);
  const heartbeat=async()=>{
    const {rows:[row]}=await f.db.pool.query<{seen:string}>(`SELECT b.last_synced_at::text AS seen
      FROM peer_sync_bindings b JOIN peer_sites s ON s.id=b.site_id WHERE b.id=$1 AND s.sync_lease_id IS NULL
      AND b.state='synced' AND b.baseline IS NOT NULL`,[pair]);
    return row?.seen;
  };
  const last=await until(heartbeat,'pair did not record its first outbound baseline');
  await f.db.pool.query('UPDATE peer_sync_bindings SET sync_ready_at=clock_timestamp() WHERE id=$1',[pair]);
  await until(async()=>{const seen=await heartbeat();return seen && seen!==last||undefined;},'second unchanged pass did not finish',15_000);
  assert.deepEqual(remote.state.puts,['Basic '+Buffer.from('connector@example.test:write-pairs').toString('base64')]);
  const {rows}=await f.db.pool.query('SELECT id FROM peer_sync_bindings WHERE site_id=$1 AND remote_id=$2',[dest,issue.id]);
  assert.deepEqual(rows,[{id:pair}]);

  const before=await heartbeat();
  remote.state.summary='Updated by the Jira operator';
  remote.state.updated=new Date().toISOString();
  await f.db.pool.query('UPDATE peer_sync_bindings SET sync_ready_at=clock_timestamp() WHERE id=$1',[pair]);
  await until(async()=>{
    const seen=await heartbeat();
    const local=await response<{title:string}>(await f.request(f.admin,'/issues/'+issue.key),200);
    return seen && seen!==before && local.title===remote.state.summary||undefined;
  },'pair did not apply the Jira update');
  await response(await f.request(f.admin,action+'/control','POST',{...selection,operation:'disable-writeback'}),200);
  await until(async()=>{
    const {rows:[current]}=await f.db.pool.query(`SELECT b.state,p.lease,p.ready_at>clock_timestamp()+interval '10 seconds' AS drained
      FROM peer_sync_bindings b JOIN peer_project_passes p ON p.site_id=b.site_id WHERE b.id=$1`,[pair]);
    if (current?.lease || !current?.drained) return;
    assert.equal(current.state,'synced');
    return true;
  },'inbound pass did not consume the shared baseline');
});
