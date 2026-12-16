import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {TestContext} from 'node:test';
import type {ProjectSyncPreview,ProjectSyncStatus} from '@taskcup/shared';
import {JiraOAuth} from '../../src/modules/peer-sync/jira-oauth';
import {issueFixture,response} from '../issues-fixture';
import {issue,localSourceServer,project} from './project-source-jira';
import {until,withWebhookEnv} from './webhooks';

export const fixtureStamp='2026-02-13T04:05:06.000+0545';
export const remoteProject=project;
export const jiraIssue=(n=1,extra:Record<string,unknown>={},target=project)=>{
  return {id:String(30000+n),key:target.key+'-'+n,fields:{...issue.fields,project:target,summary:'Поставка '+n,
    updated:fixtureStamp,comment:{total:0,startAt:0,comments:[]},attachment:[],worklog:{total:0},...extra}};
};
export const jiraComment=(id:string,text:string,extra:Record<string,unknown>={})=>({id,created:fixtureStamp,updated:fixtureStamp,body:text,...extra});
export function gate(t:TestContext) {
  let entered=false;
  let release!:()=>void;
  const wait=new Promise<void>(resolve=>{release=resolve;});
  t.after(release);
  return {release,entered:()=>entered||undefined,block:async()=>{entered=true;await wait;}};
}
type JiraIssue=ReturnType<typeof jiraIssue>;
type JiraComment=ReturnType<typeof jiraComment>;
type Reply={status:number;value?:unknown;headers?:Record<string,string>;bytes?:string};
type Request={path:string;url:URL;method:string;input:{ids?:number[];issueIdsOrKeys?:string[];fields?:string[]|{summary?:string}};authorization?:string};
export async function verifyJira(t:TestContext,state:{
  issues:JiraIssue[];projects?:typeof project[];comments?:Map<string,JiraComment[]>;delta?:JiraIssue[];
  intercept?:(request:Request)=>Promise<Reply|undefined>|Reply|undefined;
}) {
  withWebhookEnv(t);
  const tenant=randomUUID(),sourceOrigin='https://warehouse.example';
  const calls:Request[]=[];
  const puts:{id:string;summary?:string}[]=[];
  let base:string;
  base=await localSourceServer(t,(req,res)=>{
    const chunks:Buffer[]=[];
    req.on('data',chunk=>chunks.push(chunk));
    req.on('end',()=>{void serve().catch(error=>{
      if(!res.headersSent) res.writeHead(500);
      res.end(JSON.stringify({fixtureError:String(error)}));
    });});
    async function serve() {
      const url=new URL(req.url!,'http://fixture.invalid');
      const path=url.pathname.replace('/ex/jira/'+tenant,'').replace(/^\/rest\/api\/3\//,'');
      const method=req.method??'GET';
      const input=chunks.length?JSON.parse(Buffer.concat(chunks).toString('utf8')):{};
      const request={path,url,method,input,authorization:req.headers.authorization};
      calls.push(request);
      const send=({status,value,headers,bytes}:Reply)=>res.writeHead(status,{'content-type':'application/json',...headers}).end(bytes??JSON.stringify(value));
      const json=(value:unknown)=>send({status:200,value});
      const custom=await state.intercept?.(request);
      if(custom) return send(custom);
      const projects=state.projects??[project];
      if(path==='project/search') return json({startAt:0,isLast:true,values:projects});
      if(path==='serverInfo') return json({serverTime:new Date().toISOString()});
      if(path==='search/jql') {
        const jql=url.searchParams.get('jql')!;
        const projectId=/project = (\d+)/.exec(jql)?.[1];
        const keys=/project IN \(([^)]+)\)/.exec(jql)?.[1];
        const candidates=jql.includes('updated <=')&&state.delta?state.delta:state.issues;
        const rows=candidates.filter(i=>projectId?i.fields.project.id===projectId:!keys||keys.includes(JSON.stringify(i.fields.project.key)));
        return json({issues:rows,isLast:true});
      }
      const types=[{id:'10001',name:'Task',subtask:false,hierarchyLevel:0},{id:'10003',name:'Subtask',subtask:true,hierarchyLevel:-1}];
      if(/^project\/\d+\/statuses$/.test(path))
        return json(types.map(({hierarchyLevel:_level,...type})=>({...type,statuses:[{id:'1',name:'Open',statusCategory:{key:'new'}}]})));
      if(path==='issuetype/project') return json(types);
      if (['field/search','/rest/agile/1.0/board'].includes(path) || /^project\/\d+\/(version|component)$/.test(path))
        return json({startAt:0,isLast:true,total:0,values:[]});
      if(path==='changelog/bulkfetch') return json({issueChangeLogs:[]});
      if(path==='issue/bulkfetch') return json({issues:(input.issueIdsOrKeys??[]).flatMap((id:string)=>state.issues.filter(i=>i.id===id)),issueErrors:[]});
      if(path==='comment/list') {
        const values=[...(state.comments?.values()??[])].flat().filter(c=>(input.ids??[]).includes(Number(c.id)));
        return json({startAt:0,isLast:true,total:values.length,values});
      }
      const resource=/^issue\/([A-Z0-9_-]+)(?:\/(comment|worklog|changelog)(?:\/(\d+))?)?$/.exec(path);
      if(resource) {
        const row=state.issues.find(i=>i.id===resource[1]||i.key===resource[1]);
        if(!row) return send({status:404});
        if(method==='PUT') {
          puts.push({id:row.id,summary:input.fields?.summary});
          if(input.fields?.summary) row.fields.summary=input.fields.summary;
          row.fields.updated=new Date().toISOString();
          return send({status:204});
        }
        if(resource[2]==='comment') {
          const all=state.comments?.get(row.id)??[];
          if(resource[3]) {
            const found=all.find(c=>c.id===resource[3]);
            return found?json(found):send({status:404});
          }
          const startAt=Number(url.searchParams.get('startAt')??0);
          return json({startAt,total:all.length,maxResults:50,comments:all.slice(startAt,startAt+50)});
        }
        if(resource[2]) return json({startAt:0,maxResults:50,total:0,values:[],worklogs:[]});
        return json(row);
      }
      if(path.startsWith('attachment/content/')) return send({status:303,headers:{location:base+'/file/file-token/binary'}});
      if(path==='/file/file-token/binary') return send({status:200,bytes:'abc'});
      return send({status:404});
    }
  });
  const f=await issueFixture(t);
  t.mock.method(f.app.get(JiraOAuth),'cloudOrigin',()=>base);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',{provider:'jira-cloud',name:'Warehouse',baseUrl:sourceOrigin}),201);
  const path=sites+'/'+site.id,action=path+'/project-sync';
  const credential={kind:'token',token:'read-project',email:'connector@example.test',cloudId:tenant};
  const settings={enabled:false,version:0,syncComments:false,syncAttachments:false,statuses:[],actorId:null};
  await response(await f.request(f.admin,path+'/sync','PUT',{...settings,credential}),200);
  const mapping={statuses:{},types:{},priorities:{},people:{}};
  const preview=async(remoteProject=project.id)=>response<ProjectSyncPreview>(
    await f.request(f.admin,action+'/preview','POST',{remoteProject}),200);
  const start=async(remoteProject=project.id,extra:object={})=>f.request(f.admin,action+'/start','POST',{remoteProject,mapping,...extra});
  const readPass=async(remoteProject=project.id)=>(await f.db.pool.query<{
    site_id:string;project_id:string;lease:string|null;remaining:number;phase:string;state:string;last_problem:string|null;checkpoint:{page:string|null;watermark:string|null};
  }>(`SELECT p.*,s.project_id,extract(epoch from p.ready_at-clock_timestamp())::float8 AS remaining
    FROM peer_project_passes p JOIN peer_sites s ON s.id=p.site_id WHERE p.source_site_id=$1 AND p.remote_project=$2`,[site.id,remoteProject])).rows[0];
  const idle=async(remoteProject=project.id)=>until(async()=>{
    const row=await readPass(remoteProject);
    if(row?.state==='failed') assert.fail('pass failed '+row.last_problem);
    return row?.phase==='changes'&&!row.lease&&row.remaining>10?row:undefined;
  },'pass did not drain',25_000);
  const cycle=async(remoteProject=project.id)=>{
    await idle(remoteProject);
    const before=calls.filter(c=>c.path==='search/jql'&&c.url.searchParams.get('jql')?.includes('updated <=')).length;
    await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE source_site_id=$1 AND remote_project=$2',[site.id,remoteProject]);
    await until(async()=>calls.filter(c=>c.path==='search/jql'&&c.url.searchParams.get('jql')?.includes('updated <=')).length>before||undefined,'delta did not run');
    return idle(remoteProject);
  };
  const control=async(operation:string,remoteProject=project.id)=>f.request(f.admin,action+'/control','POST',{operation,remoteProject});
  const writable=async(remoteProject=project.id)=>{
    const pass=await idle(remoteProject);
    const {rows:[account]}=await f.db.pool.query<{id:string}>(`INSERT INTO users(name,email,service_account)
      VALUES('Warehouse exchange',$1,true) RETURNING id`,[randomUUID()+'@example.test']);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[pass.project_id,account!.id]);
    await response(await f.request(f.admin,'/projects/'+pass.project_id+'/peer-sites/'+pass.site_id+'/sync','PUT',
      {...settings,version:1,enabled:true,actorId:account!.id,remoteProjects:[remoteProject],credential:{...credential,token:'write-pairs'}}),200);
    return pass;
  };
  const addViewer=async(projectId:string)=>f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[projectId,f.viewer.id]);
  const importProject=async(remoteProject=project.id)=>response<ProjectSyncStatus>(await start(remoteProject),200);
  return {...f,jiraBase:base,site,path,action,calls,puts,start,importProject,preview,idle,cycle,control,writable,addViewer,readPass};
}
