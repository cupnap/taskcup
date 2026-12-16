import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncPreview} from '@taskcup/shared';
import {AzureDevOpsClient} from '../src/modules/peer-sync/providers/azure-devops-http';
import {issueFixture,response} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {azureDevOpsFixture,azureProject,token} from './fixtures/project-source-azure-devops';
import {project as youtrackProject,served,states,types,youtrackFixture,youtrackIssue,type YouTrackSource} from './fixtures/project-source-youtrack';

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

function idle(f:{db:Site['db'];site:{id:string}}) {
  return until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{site:string;project:string;snapshot:Date}>(`SELECT p.site_id AS site,s.project_id AS project,p.next_snapshot_at AS snapshot
      FROM peer_project_passes p JOIN peer_sites s ON s.id=p.site_id
      WHERE p.source_site_id=$1 AND p.phase='changes' AND p.state='running' AND p.lease IS NULL AND p.ready_at>clock_timestamp()
        AND NOT EXISTS(SELECT FROM peer_project_detail_pages d WHERE d.site_id=p.site_id)`,[f.site.id]);
    return row;
  },'the transfer must settle',30_000);
}

async function levels(f:{db:Site['db']},project:string) {
  const {rows}=await f.db.pool.query<{number:number;level:string;parent:number|null}>(`SELECT i.number,c.level,p.number AS parent FROM issues i
    JOIN issue_types t ON t.id=i.type_id JOIN issue_type_catalogue c ON c.id=t.catalogue_id LEFT JOIN issues p ON p.id=i.parent_id
    WHERE i.project_id=$1 ORDER BY i.number`,[project]);
  return rows.map(row=>[row.number,row.level,row.parent]);
}

test('an Azure epic retyped to standard work while its children are transferred stays placeable',async t=>{
  const f=await connectedSite(t);
  await start(f);
  const first=await idle(f);
  assert.deepEqual(await levels(f,first.project),[[101,'epic',null],[102,'standard',101],[103,'subtask',102]]);

  const epic=f.state.items.find(item=>item.id===101)!;
  f.state.now=new Date(f.state.now.getTime()+60_000);
  epic.fields={...epic.fields,'System.WorkItemType':'Issue','System.ChangedDate':f.state.now.toISOString()};
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=statement_timestamp() WHERE source_site_id=$1',[f.site.id]);
  await until(async()=>{
    const {rows:[row]}=await f.db.pool.query(`SELECT 1 FROM peer_project_reports r WHERE r.site_id=$1 AND r.remote_id='101'
      UNION ALL SELECT 1 FROM issues i JOIN issue_types t ON t.id=i.type_id WHERE i.project_id=$2 AND i.number=101 AND NOT t.epic`,[first.site,first.project]);
    return row;
  },'the delta must reach the retyped epic',30_000).catch(()=>undefined);
  await idle(f);

  // A full snapshot re-reads every work item, so it would place the children again under the retyped parent.
  await f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=clock_timestamp(),ready_at=clock_timestamp() WHERE source_site_id=$1',[f.site.id]);
  await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{due:boolean}>(`SELECT next_snapshot_at>clock_timestamp()+interval '23 hours' AS due
      FROM peer_project_passes WHERE source_site_id=$1 AND phase='changes' AND lease IS NULL`,[f.site.id]);
    return row?.due?row:undefined;
  },'the full snapshot must finish',30_000);
  await idle(f);

  const placed=await levels(f,first.project);
  const {rows:reports}=await f.db.pool.query<{remote:string;reason:string;codes:string[]|null}>(`SELECT remote_id AS remote,reason,warning_codes AS codes
    FROM peer_project_reports WHERE site_id=$1 AND reason IN ('invalid-record','missing-parent') ORDER BY remote_id`,[first.site]);
  t.diagnostic('placed after retype: '+JSON.stringify(placed)+' reports: '+JSON.stringify(reports));
  assert.deepEqual({placed,reports},{placed:[[101,'standard',null],[102,'subtask',101],[103,'subtask',101]],reports:[]},
    'the source hierarchy after the retype must reach Taskcup without rejected records');
});

// YouTrack places issues by their ancestors' types, so retyping the top issue moves the whole subtree a level down
// while the delta only reports the retyped issue.
test('a YouTrack epic retyped to a task brings its transferred subtree a level down',async t=>{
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
  const first=await idle({...f,site});
  assert.deepEqual(await levels(f,first.project),[[1,'epic',null],[2,'standard',1],[3,'subtask',2]]);

  const retyped=youtrackIssue(1,{summary:epic.summary,updated:Date.parse(served),fields:{state:states.open,type:types.task}});
  source.issues[0]=retyped;
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=statement_timestamp() WHERE source_site_id=$1',[site.id]);
  const expected=[[1,'standard',null],[2,'subtask',1],[3,'subtask',1]];
  const placed=await until(async()=>{
    const current=await levels(f,first.project);
    const {rows:[queue]}=await f.db.pool.query('SELECT 1 FROM peer_project_issue_retries WHERE site_id=$1 AND ready',[first.site]);
    return JSON.stringify(current)===JSON.stringify(expected) && !queue?current:undefined;
  },'the retyped subtree must settle',30_000).catch(async()=>levels(f,first.project));
  const {rows:reports}=await f.db.pool.query<{remote:string;reason:string}>(`SELECT remote_id AS remote,reason FROM peer_project_reports
    WHERE site_id=$1 AND reason IN ('invalid-record','missing-parent') ORDER BY remote_id`,[first.site]);
  assert.deepEqual({placed,reports},{placed:expected,reports:[]},'the delta must move the subtree without rejected records');
});
