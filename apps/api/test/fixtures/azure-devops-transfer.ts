import {randomUUID} from 'node:crypto';
import type {TestContext} from 'node:test';
import type {ProjectSyncPreview} from '@taskcup/shared';
import {PeerSyncStore,type SyncSite} from '../../src/modules/peer-sync/sync-store';
import {connectAzureDevOpsProjectSource} from '../../src/modules/peer-sync/providers/azure-devops-project';
import {AzureDevOpsClient} from '../../src/modules/peer-sync/providers/azure-devops-http';
import type {SourceIssue} from '../../src/modules/peer-sync/project-source';
import {issueFixture,response} from '../issues-fixture';
import {azureDevOpsFixture,azureProject,token} from './project-source-azure-devops';
import {until,withWebhookEnv} from './webhooks';

export const project={id:azureProject.id,key:'FF',name:azureProject.name};
export const start={page:null,watermark:null};

export async function directSource(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const fixture=await azureDevOpsFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,provider:'azure-devops',baseUrl:fixture.base,version:1,available:true,oauthPeerId:null};
  const source=await connectAzureDevOpsProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token},new AbortController().signal);
  return {source,...fixture};
}

export function available(issue:SourceIssue|undefined) {
  if (issue?.availability!=='available') throw Error('expected an available work item');
  return issue;
}

export async function connectedSite(t:TestContext) {
  withWebhookEnv(t);
  const fixture=await azureDevOpsFixture(t);
  const connect=AzureDevOpsClient.connect.bind(AzureDevOpsClient);
  t.mock.method(AzureDevOpsClient,'connect',(...args:Parameters<typeof AzureDevOpsClient.connect>)=>
    connect(args[0],{...args[1],baseUrl:fixture.base},args[2],args[3]));
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',
    {provider:'azure-devops',name:'Fabrikam',baseUrl:'https://dev.azure.com/fabrikam'}),201);
  const path=sites+'/'+site.id;
  return {...f,...fixture,site,path,action:path+'/project-sync',selection:{remoteProject:azureProject.id}};
}
type Connected=Awaited<ReturnType<typeof connectedSite>>;

// The pass waits for the next catch-up and every comment and file page is read.
export function settledPass(f:Connected) {
  return until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{site:string;project:string}>(`SELECT p.site_id AS site,s.project_id AS project
      FROM peer_project_passes p JOIN peer_sites s ON s.id=p.site_id
      WHERE p.source_site_id=$1 AND p.phase='changes' AND p.state='running' AND p.lease IS NULL AND p.ready_at>clock_timestamp()
        AND NOT EXISTS(SELECT FROM peer_project_detail_pages d WHERE d.site_id=p.site_id)`,[f.site.id]);
    return row;
  },'the transfer must finish its run',20_000);
}

export async function transferProject(f:Connected,{files=false}:{files?:boolean}={}) {
  await response(await f.request(f.admin,f.path+'/sync','PUT',{version:0,enabled:false,syncComments:files,syncAttachments:files,
    statuses:[],actorId:null,credential:{kind:'token',token}}),200);
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,f.action+'/preview','POST',f.selection),200);
  const priority=preview.targets.priorities[0]!.id;
  const mapping={types:{},statuses:{},people:{},priorities:Object.fromEntries(preview.options.priorities.map(value=>[value.id,priority]))};
  await response(await f.request(f.admin,f.action+'/start','POST',{...f.selection,confirmUnrestricted:true,mapping}),200);
  return {preview,...await settledPass(f)};
}

// Another catch-up over the work items changed since the last one.
export async function catchUp(f:Connected) {
  await f.db.pool.query("UPDATE peer_project_passes SET ready_at=statement_timestamp()-interval '1 second' WHERE source_site_id=$1",[f.site.id]);
  await settledPass(f);
}

export async function reports(f:Connected,site:string,...reasons:string[]) {
  const {rows}=await f.db.pool.query<{id:string;reason:string;key:string|null;warnings:string[]|null}>(`SELECT remote_id AS id,reason,
    remote_issue_key AS key,warning_codes AS warnings FROM peer_project_reports WHERE site_id=$1 AND reason=ANY($2) ORDER BY reason,remote_id`,[site,reasons]);
  return rows;
}
