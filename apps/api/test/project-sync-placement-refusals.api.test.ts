import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncPreview} from '@taskcup/shared';
import {AzureDevOpsClient} from '../src/modules/peer-sync/providers/azure-devops-http';
import {issueFixture,response} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {azureDevOpsFixture,azureProject,otherProject,token,workItemRow} from './fixtures/project-source-azure-devops';
import {project as youtrackProject,served,states,types,youtrackFixture,youtrackIssue,type YouTrackSource} from './fixtures/project-source-youtrack';

const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));

async function connectedSite(t:TestContext) {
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

type Site=Awaited<ReturnType<typeof connectedSite>>;

async function start(f:Site) {
  await response(await f.request(f.admin,f.path+'/sync','PUT',{version:0,enabled:false,syncComments:false,syncAttachments:false,
    statuses:[],actorId:null,credential:{kind:'token',token}}),200);
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,f.action+'/preview','POST',f.selection),200);
  const priority=preview.targets.priorities[0]!.id;
  const mapping={types:{},statuses:{},people:{},priorities:Object.fromEntries(preview.options.priorities.map(value=>[value.id,priority]))};
  await response(await f.request(f.admin,f.action+'/start','POST',{...f.selection,confirmUnrestricted:true,mapping}),200);
}

function idle(f:Site,timeout=30_000) {
  return until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{site:string;project:string}>(`SELECT p.site_id AS site,s.project_id AS project
      FROM peer_project_passes p JOIN peer_sites s ON s.id=p.site_id
      WHERE p.source_site_id=$1 AND p.phase='changes' AND p.state='running' AND p.lease IS NULL AND p.ready_at>clock_timestamp()
        AND NOT EXISTS(SELECT FROM peer_project_detail_pages d WHERE d.site_id=p.site_id)`,[f.site.id]);
    return row;
  },'the transfer must settle',timeout);
}

async function levels(f:Site,project:string) {
  const {rows}=await f.db.pool.query<{number:number;level:string;parent:number|null}>(`SELECT i.number,c.level,p.number AS parent FROM issues i
    JOIN issue_types t ON t.id=i.type_id JOIN issue_type_catalogue c ON c.id=t.catalogue_id LEFT JOIN issues p ON p.id=i.parent_id
    WHERE i.project_id=$1 ORDER BY i.number`,[project]);
  return rows.map(row=>[row.number,row.level,row.parent]);
}

// Event 1: an Azure Issue with a Task below it is promoted to an Epic, so the Task would become standard work.
// Event 2: at the same time the Task is moved to another Azure project. A bulk read leaves a moved item out.
// The pass must settle: either the Epic is placed, or the refusal is reported. It must not re-read the pair forever.
test('an Azure issue promoted to an epic while its subtask moves to another project settles without endless re-reads',async t=>{
  const f=await connectedSite(t);
  f.state.items.push(workItemRow(f.base,201,'Issue','Склад Б'),workItemRow(f.base,202,'Task','Пересчитать склад Б',{parent:201}));
  await start(f);
  const first=await idle(f);
  const before=await levels(f,first.project);
  assert.deepEqual(before.filter(row=>Number(row[0])>200),[[201,'standard',null],[202,'subtask',201]]);

  f.state.now=new Date(f.state.now.getTime()+60_000);
  const changed=f.state.now.toISOString();
  const promoted=f.state.items.find(item=>item.id===201)!,moved=f.state.items.find(item=>item.id===202)!;
  promoted.fields={...promoted.fields,'System.WorkItemType':'Epic','System.ChangedDate':changed};
  moved.project=otherProject.id;
  moved.fields={...moved.fields,'System.TeamProject':otherProject.name,'System.AreaPath':otherProject.name,
    'System.IterationPath':otherProject.name,'System.ChangedDate':changed};
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=statement_timestamp() WHERE source_site_id=$1',[f.site.id]);
  await pause(15_000);
  const queries=f.state.wiql.length;
  await pause(10_000);
  const rereads=f.state.wiql.length-queries;
  const settled=await idle(f,5_000).then(()=>true,()=>false);
  const placed=(await levels(f,first.project)).filter(row=>Number(row[0])>200);
  const {rows:reports}=await f.db.pool.query<{remote:string;reason:string}>(`SELECT remote_id AS remote,reason FROM peer_project_reports
    WHERE site_id=$1 ORDER BY remote_id,reason`,[first.site]);
  const {rows:queue}=await f.db.pool.query(`SELECT remote_id,ready FROM peer_project_issue_retries WHERE site_id=$1 ORDER BY remote_id`,[first.site]);
  t.diagnostic('wiql in 10 s: '+String(rereads)+' settled='+String(settled)+' placed='+JSON.stringify(placed)+
    ' reports='+JSON.stringify(reports)+' queue='+JSON.stringify(queue));
  // Event 3: an unrelated work item is renamed in the source; the regular delta must still deliver it.
  const other=f.state.items.find(item=>item.id===101)!;
  f.state.now=new Date(f.state.now.getTime()+60_000);
  other.fields={...other.fields,'System.Title':'Склад после ревизии','System.ChangedDate':f.state.now.toISOString()};
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=statement_timestamp() WHERE source_site_id=$1',[f.site.id]);
  const renamed=await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{title:string}>('SELECT title FROM issues WHERE project_id=$1 AND number=101',[first.project]);
    return row?.title==='Склад после ревизии'?row:undefined;
  },'rename',30_000).then(()=>true,()=>false);
  t.diagnostic('unrelated rename delivered within 30 s: '+String(renamed));
  assert.ok(rereads<=3 && settled && renamed,`the pass keeps re-reading the promoted issue: ${String(rereads)} WIQL queries in 10 s, settled=${String(settled)}, unrelated rename delivered=${String(renamed)}, queue=${JSON.stringify(queue)}`);
  const epic=placed.find(row=>row[0]===201)!;
  assert.ok(epic[1]==='epic' || reports.some(row=>row.remote==='201'),
    'the promotion was neither placed nor reported: '+JSON.stringify({placed,reports}));
});

// Event 1: a YouTrack epic is retyped to a task; the delta reports only the epic. Event 2: in Taskcup the epic also holds
// a local issue the source does not know, so its retype is refused and reported. The transferred task below the epic
// must not lose its parent for a retype that never happened.
test('a refused YouTrack retype keeps the transferred child under its parent',async t=>{
  withWebhookEnv(t);
  const epic=youtrackIssue(1,{summary:'Переезд склада',fields:{state:states.open,type:types.epic}});
  const task=youtrackIssue(2,{summary:'Пересчитать запас',parent:epic});
  const check=youtrackIssue(3,{summary:'Сверить накладные',parent:task});
  const source:YouTrackSource={issues:[epic,task,check],comments:new Map(),workItems:new Map(),attachments:new Map(),files:new Map(),
    sprintIssues:[],status:200,calls:[]};
  const base=await youtrackFixture(t,source);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',{provider:'youtrack',name:'Склад YouTrack',baseUrl:'https://youtrack.example/youtrack'}),201);
  await f.db.pool.query('UPDATE peer_sites SET base_url=$2 WHERE id=$1',[site.id,base]);
  const path=sites+'/'+site.id;
  await response(await f.request(f.admin,path+'/sync','PUT',{enabled:false,version:0,syncComments:false,syncAttachments:false,statuses:[],actorId:null,
    credential:{kind:'token',token:'perm:warehouse.reader'}}),200);
  await response(await f.request(f.admin,path+'/project-sync/start','POST',{remoteProject:youtrackProject.id,mapping:{statuses:{},types:{},priorities:{},people:{}}}),200);
  const g={...f,site} as unknown as Site;
  const first=await idle(g);
  assert.deepEqual(await levels(g,first.project),[[1,'epic',null],[2,'standard',1],[3,'subtask',2]]);

  const {rows:[ids]}=await f.db.pool.query<{epic:string;type:string}>(`SELECT i.id AS epic,(SELECT t.id FROM issue_types t JOIN issue_type_catalogue c ON c.id=t.catalogue_id
    WHERE t.project_id=$1 AND c.level='standard' AND t.available ORDER BY t.id LIMIT 1) AS type FROM issues i WHERE i.project_id=$1 AND i.number=1`,[first.project]);
  await response(await f.request(f.admin,'/projects/'+first.project+'/issues','POST',{title:'Локальная заметка к переезду',typeId:ids!.type,parentId:ids!.epic}),201);
  const withLocal=await levels(g,first.project);

  source.issues[0]=youtrackIssue(1,{summary:epic.summary,updated:Date.parse(served),fields:{state:states.open,type:types.task}});
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=statement_timestamp() WHERE source_site_id=$1',[site.id]);
  await until(async()=>{
    const {rows:[row]}=await f.db.pool.query("SELECT 1 FROM peer_project_reports WHERE site_id=$1 AND remote_id='2-41' AND reason='invalid-record'",[first.site]);
    return row;
  },'the refused retype was not reported',30_000).catch(()=>undefined);
  await pause(5000);
  await idle(g);
  const placed=await levels(g,first.project);
  const {rows:reports}=await f.db.pool.query<{remote:string;reason:string}>(`SELECT remote_id AS remote,reason FROM peer_project_reports
    WHERE site_id=$1 AND reason IN ('invalid-record','missing-parent') ORDER BY remote_id`,[first.site]);
  t.diagnostic('before='+JSON.stringify(withLocal)+' after='+JSON.stringify(placed)+' reports='+JSON.stringify(reports));
  const child=placed.find(row=>row[0]===2)!;
  assert.equal(child[2],1,'the transferred task lost its parent for a refused retype: '+JSON.stringify({placed,reports}));
});
