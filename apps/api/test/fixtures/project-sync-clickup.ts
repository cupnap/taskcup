import assert from 'node:assert/strict';
import type {TestContext} from 'node:test';
import type {ProjectSyncMapping,ProjectSyncPreview} from '@taskcup/shared';
import {connectClickUpProjectSource} from '../../src/modules/peer-sync/providers/clickup-project';
import {PeerSyncStore} from '../../src/modules/peer-sync/sync-store';
import {issueFixture,response} from '../issues-fixture';
import {clickUpFixture,remoteProject,token} from './project-source-clickup';
import {until,withWebhookEnv} from './webhooks';

export async function clickUpSetup(t:TestContext) {
  withWebhookEnv(t);
  const remote=await clickUpFixture(t);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string;baseUrl:string}>(await f.request(f.admin,sites,'POST',{provider:'clickup',name:'Acme ClickUp'}),201);
  assert.equal(site.baseUrl,'https://api.clickup.com');
  await f.db.pool.query('UPDATE peer_sites SET base_url=$2 WHERE id=$1',[site.id,remote.origin]);
  const path=sites+'/'+site.id;
  const settings={version:0,enabled:false,actorId:null,syncComments:true,syncAttachments:true,syncWorklogs:true,statuses:[]};
  await response(await f.request(f.admin,path+'/sync','PUT',{...settings,credential:{kind:'token',token}}),200);
  const action=path+'/project-sync',selection={remoteProject};
  const source=()=>connectClickUpProjectSource(f.app.get(PeerSyncStore),{id:site.id,projectId:f.main.id,baseUrl:remote.origin,provider:'clickup',
    version:1,available:true,oauthPeerId:null},{kind:'token',token},new AbortController().signal);
  return {f,remote,site,path,action,selection,settings,source};
}

export type ClickUpSetup=Awaited<ReturnType<typeof clickUpSetup>>;

export async function transfer({f,action,selection}:ClickUpSetup,chosen:(preview:ProjectSyncPreview)=>Partial<ProjectSyncMapping>=()=>({}),tries=1) {
  const post=async(endpoint:string,body:object)=>{
    for (let left=tries;;left--) {
      const reply=await f.request(f.admin,action+endpoint,'POST',body);
      if (left===1 || reply.status!==503) return reply;
    }
  };
  const preview=await response<ProjectSyncPreview>(await post('/preview',selection),200);
  const mapping:ProjectSyncMapping={types:{},statuses:{},people:{},priorities:Object.fromEntries(preview.options.priorities.map(option=>[option.id,
    option.suggested??preview.targets.priorities.find(target=>target.name.toLowerCase()===option.name)?.id??preview.targets.priorities[0]!.id])),...chosen(preview)};
  await response(await post('/start',{...selection,confirmUnrestricted:true,mapping}),200);
  return preview;
}

export async function settled({f,site}:ClickUpSetup) {
  return until(async()=>{
    const {rows:[pass]}=await f.db.pool.query<{site_id:string;state:string;last_problem:string|null}>(`SELECT p.site_id,p.state,p.last_problem
      FROM peer_project_passes p WHERE p.source_site_id=$1 AND p.phase='changes' AND p.lease IS NULL AND p.ready_at>clock_timestamp()
      AND NOT EXISTS(SELECT FROM peer_project_detail_pages d WHERE d.site_id=p.site_id)`,[site.id]);
    if (pass) assert.notEqual(pass.state,'failed','worker stopped with '+pass.last_problem);
    return pass;
  },'the ClickUp space did not finish its transfer',30_000);
}
