import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import type {TestContext} from 'node:test';
import type {ProjectSyncPreview,ProjectSyncMapping,ProjectSyncStatus} from '@taskcup/shared';
import {SourceFailure,type ProjectSource,type SourceCheckpoint,type SourceIssue,type SourceIssueIdentity,type SourceItem,type SourceProject} from '../../src/modules/peer-sync/project-source';
import {ProjectSources} from '../../src/modules/peer-sync/project-sources';
import {issueFixture,response} from '../issues-fixture';
import {until} from './webhooks';

export const origin={id:'417',key:'SHOP',name:'Orders and shipping'};
const author={id:'user-137',name:'Warehouse operator',active:false};
export const created='2019-08-03T08:13:52.000Z';
const updated='2021-12-17T22:13:11.000Z';
const description={text:'Сверить накладные',warnings:[]};
export function sourceIssue(number:number):Extract<SourceIssue,{availability:'available'}> {
  return {id:String(30000+number),key:'SHOP-'+number,availability:'available',title:'Поставка '+number,
    description,created,updated,author,assignee:null,type:{id:'t',name:'Task'},status:{id:'s',name:'To Do'},priority:null,
    parent:null,labels:[],comments:0,attachments:0,worklogs:0,links:[]};
}

export class PassSource implements ProjectSource {
  capabilities:ProjectSource['capabilities']={changes:'cursor',webhooks:false,writeBack:false};
  changeItems:SourceIssue[]=[];
  calls:{operation:string;cursor:string|null}[]=[];
  before: (operation:string,cursor:string|null)=>Promise<void>=async()=>{};
  mode:'up'|'revoked'|'offline'='up';
  detailsByKind:Partial<Record<SourceItem['kind'],SourceItem[]>>={};
  withDetails=false;
  issue=sourceIssue;
  constructor(readonly count=3,readonly pageSize=2) {}
  private async request(operation:string,cursor:string|null) {
    this.calls.push({operation,cursor});
    await this.before(operation,cursor);
    if(this.mode==='revoked')throw new SourceFailure('authorization');
    if(this.mode==='offline')throw new SourceFailure('retry',60_000);
  }
  async projects(page:string|null) {await this.request('projects',page);return {items:[origin],next:null};}
  async issues(_project:SourceProject,cursor:SourceCheckpoint) {
    await this.request('issues',cursor.page);
    const start=Number(cursor.page??0);
    const size=Math.min(this.pageSize,this.count-start);
    const items=Array.from({length:size},(_,i)=>this.issue(start+i+1));
    if(this.withDetails && !start && items[0]) {
      items[0].comments=this.detailsByKind.comment?.length??0;
      items[0].worklogs=this.detailsByKind.worklog?.length??0;
      items[0].attachments=this.detailsByKind.attachment?.length??0;
    }
    return {items,next:start+size<this.count?String(start+size):null,watermark:'checkpoint-1'};
  }
  async changes(_project:SourceProject,cursor:SourceCheckpoint) {
    await this.request('changes',cursor.page);
    return {items:this.changeItems,next:null,watermark:'checkpoint-2'};
  }
  async details(_project:SourceProject,_issue:SourceIssueIdentity,kind:SourceItem['kind'],page:string|null) {
    await this.request(kind,page);
    const items=this.detailsByKind[kind]??[];
    const index=Number(page??0);
    return {items:items.slice(index,index+1),next:index+1<items.length?String(index+1):null};
  }
  async people() {return {items:[author],next:null};}
  async attachment() {await this.request('download',null);return Readable.from([Buffer.from('abc')]);}
}

export const jiraSite={provider:'jira-cloud',name:'External warehouse',baseUrl:'https://warehouse.example',remoteProject:origin.id,
  credential:{kind:'token',email:'operator@example.test',token:'fixture'} as object};
export async function passFixture<S extends ProjectSource>(t:TestContext,from:S|((f:Awaited<ReturnType<typeof issueFixture>>)=>Promise<S>),options:typeof jiraSite=jiraSite,
  prepare?:(app:Awaited<ReturnType<typeof issueFixture>>['app'])=>Promise<void>) {
  const f=await issueFixture(t);
  await prepare?.(f.app);
  // As in the application, a source made by a function is connected again for every turn of the worker.
  const connect=async()=>typeof from==='function'?from(f):from,source=await connect();
  t.mock.method(ProjectSources.prototype,'connect',connect);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',
    {name:options.name,provider:options.provider,baseUrl:options.baseUrl}),201);
  const base=sites+'/'+site.id;
  await response(await f.request(f.admin,base+'/sync','PUT',{version:0,enabled:false,actorId:null,syncComments:true,
    syncAttachments:true,syncWorklogs:true,statuses:[],credential:options.credential}),200);
  const path=base+'/project-sync';
  const selection={remoteProject:options.remoteProject};
  const get=async<T>(endpoint:string)=>response<T>(await f.request(f.admin,path+'/'+endpoint),200);
  const post=async<T>(endpoint:string,body:object)=>{
    const res=await f.request(f.admin,path+'/'+endpoint,'POST',body);
    assert.ok(res.ok,'POST '+endpoint+' returned '+res.status+' '+(!res.ok?await res.text():''));
    return res.json() as Promise<T>;
  };
  const selectionStatus=async()=>(await get<ProjectSyncStatus>('status?remoteProject='+options.remoteProject)).pass;
  const control=(operation:string)=>post<ProjectSyncStatus>('control',{...selection,operation});
  // The next reading of the source, due at once whatever its daily limit of calls.
  const wake=()=>f.db.pool.query(`UPDATE peer_project_passes SET ready_at=statement_timestamp(),polling=polling||'{"due":true}' WHERE source_site_id=$1`,[site.id]);
  // The time between two readings of the source catalogue, without waiting for it.
  const later=(hours=1)=>f.db.pool.query("UPDATE peer_project_environment_refs SET missing_since=missing_since-$1*interval '1 hour'",[hours]);
  const passRow=async()=>{
    const {rows:[row]}=await f.db.pool.query<{phase:string;state:string;processed:string;checkpoint:SourceCheckpoint;lease:string|null;remaining:number;site_id:string;last_problem:string|null}>(
      `SELECT phase,state,processed,checkpoint,lease,site_id,last_problem,extract(epoch FROM ready_at-clock_timestamp())::float8 AS remaining
       FROM peer_project_passes WHERE source_site_id=$1`,[site.id]);
    return row;
  };
  const start=async(afterPreview?:()=>void,choices:{confirmUnrestricted?:boolean;fields?:ProjectSyncMapping['fields']}={})=>{
    const {fields,...confirmation}=choices;
    const preview=await post<ProjectSyncPreview>('preview',selection);
    const mapping:ProjectSyncMapping={statuses:{},types:{},priorities:{},people:{},...fields&&{fields}};
    for (const kind of ['statuses','types','priorities'] as const) {
      for (const value of preview.options[kind]) {
        const match=value.suggested??preview.targets[kind].find(entry=>entry.name.toLowerCase()===value.name.toLowerCase())?.id;
        if(match)mapping[kind][value.id]=match;
      }
    }
    afterPreview?.();
    return post<ProjectSyncStatus>('start',{...selection,...preview.accessConfirmationRequired&&{confirmUnrestricted:true},...confirmation,mapping});
  };
  const healthy=async()=>{
    const pass=await passRow();
    assert.notEqual(pass?.state,'failed','worker stopped with '+pass?.last_problem+' at '+JSON.stringify(pass?.checkpoint));
    return pass;
  };
  const phase=async(expected:string)=>until(async()=>{
    const pass=await healthy();return pass?.phase===expected && !pass.lease?pass:undefined;
  },'pass did not reach '+expected,20_000);
  const idle=async()=>until(async()=>{
    const pass=await healthy();
    return pass?.phase==='changes' && pass.state==='running' && !pass.lease && pass.remaining>10?pass:undefined;
  },'project worker did not finish its initial catch-up',20_000);
  const rows=async()=>(await f.db.pool.query<{number:number;title:string;state:string;version:string;id:string}>(`
    SELECT i.number,i.title,i.id,b.state,i.xmin::text AS version FROM issues i JOIN peer_sync_bindings b ON b.issue_id=i.id
    JOIN peer_project_passes p ON p.site_id=b.site_id AND p.source_site_id=$1 ORDER BY i.number`,[site.id])).rows;
  return {...f,source,connect,site,path,selection,control,start,passRow,healthy,phase,idle,wake,later,rows,status:selectionStatus};
}
