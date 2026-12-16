import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ProjectSyncMapping,ProjectSyncPreview} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {GitLabClient} from '../src/modules/peer-sync/providers/gitlab-project-http';
import {gitlabProjectFixture,sourceProject} from './fixtures/project-source-gitlab';

const token={kind:'token' as const,token:'gitlab-read-api'};

// An administrator saves the source settings again (a rotated token, or one option changed) while the worker is reading a page.
test('saving the source connection while a page is read keeps the transfer running',async t=>{
  withWebhookEnv(t);
  const {base}=await gitlabProjectFixture(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',{provider:'gitlab',name:'Warehouse GitLab',baseUrl:'https://gitlab.example'}),201);
  await f.db.pool.query('UPDATE peer_sites SET base_url=$2 WHERE id=$1',[site.id,base]);
  const path=sites+'/'+site.id;
  const settings={enabled:false,syncComments:true,syncAttachments:true,syncWorklogs:true,statuses:[],actorId:null};
  await response(await f.request(f.admin,path+'/sync','PUT',{...settings,version:0,credential:token}),200);
  const action=path+'/project-sync',selection={remoteProject:sourceProject.id};
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,action+'/preview','POST',selection),200);
  const mapping:ProjectSyncMapping={statuses:{},types:{},priorities:{},people:{}};
  for (const kind of ['statuses','types','priorities'] as const) for (const value of preview.options[kind]) {
    const match=value.suggested??(value.requiresMapping?undefined:preview.targets[kind].find(entry=>entry.name.toLowerCase()===value.name.toLowerCase())?.id);
    if (match) mapping[kind][value.id]=match;
  }
  let reading:()=>void=()=>undefined;
  const inFlight=new Promise<void>(resolve=>{reading=resolve;});
  let release:()=>void=()=>undefined;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  let held=false;
  const get=GitLabClient.prototype.get;
  t.mock.method(GitLabClient.prototype,'get',async function(this:GitLabClient,route:string) {
    if (route.endsWith('/links') && !held) {
      held=true;
      reading();
      await gate;
    }
    return get.call(this,route);
  });
  await response(await f.request(f.admin,action+'/start','POST',{...selection,mapping}),200);
  await inFlight;
  const {rows:[config]}=await f.db.pool.query<{version:number}>('SELECT version FROM peer_sync_configurations WHERE site_id=$1',[site.id]);
  await response(await f.request(f.admin,path+'/sync','PUT',{...settings,version:config!.version,credential:token}),200);
  release();
  const pass=await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{state:string;phase:string;problem:string|null}>(`SELECT state,phase,last_problem AS problem
      FROM peer_project_passes WHERE source_site_id=$1 AND lease IS NULL AND (state<>'running' OR phase='changes')`,[site.id]);
    return row;
  },'the pass must either finish its snapshot or stop',30_000);
  t.diagnostic('pass after the settings were saved: '+JSON.stringify(pass));
  assert.deepEqual({state:pass.state,phase:pass.phase},{state:'running',phase:'changes'},
    'a valid connection saved during a page must not stop the transfer: '+JSON.stringify(pass));
});
