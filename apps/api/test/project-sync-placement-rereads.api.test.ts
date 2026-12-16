import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncPreview} from '@taskcup/shared';
import {ApiError} from '../src/core';
import {Issues} from '../src/modules/issues';
import {AzureDevOpsClient} from '../src/modules/peer-sync/providers/azure-devops-http';
import {issueFixture,response} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {azureDevOpsFixture,azureProject,token,workItemRow} from './fixtures/project-source-azure-devops';
import {project as youtrackProject,served,states,types,youtrackFixture,youtrackIssue,type YouTrackSource} from './fixtures/project-source-youtrack';

type Db=Awaited<ReturnType<typeof issueFixture>>['db'];
type Pass={site:string;project:string};

function settled(db:Db,sourceSite:string,timeout=30_000) {
  return until(async()=>{
    const {rows:[row]}=await db.pool.query<Pass>(`SELECT p.site_id AS site,s.project_id AS project
      FROM peer_project_passes p JOIN peer_sites s ON s.id=p.site_id
      WHERE p.source_site_id=$1 AND p.phase='changes' AND p.state='running' AND p.lease IS NULL AND p.ready_at>clock_timestamp()
        AND NOT EXISTS(SELECT FROM peer_project_detail_pages d WHERE d.site_id=p.site_id)`,[sourceSite]);
    return row;
  },'the transfer must settle',timeout);
}

async function levels(db:Db,project:string) {
  const {rows}=await db.pool.query<{number:number;level:string;parent:number|null}>(`SELECT i.number,c.level,p.number AS parent FROM issues i
    JOIN issue_types t ON t.id=i.type_id JOIN issue_type_catalogue c ON c.id=t.catalogue_id LEFT JOIN issues p ON p.id=i.parent_id
    WHERE i.project_id=$1 ORDER BY i.number`,[project]);
  return rows.map(row=>[row.number,row.level,row.parent]);
}

const wake=(db:Db,sourceSite:string)=>db.pool.query('UPDATE peer_project_passes SET ready_at=statement_timestamp() WHERE source_site_id=$1',[sourceSite]);

async function title(db:Db,project:string,number:number) {
  const {rows:[row]}=await db.pool.query<{title:string}>('SELECT title FROM issues WHERE project_id=$1 AND number=$2',[project,number]);
  return row?.title;
}

// The class: a record re-read for its placement that the source never returns in a usable form. Whatever the provider,
// the queue waits longer between rounds, gives up with a report, and never holds back the ordinary changes.
async function assertBounded(t:TestContext,db:Db,sourceSite:string,pass:Pass,reads:()=>number,rename:()=>Promise<void>,
  renamed:{number:number;title:string},parent:string) {
  const before=reads();
  await rename();
  const delivered=await until(async()=>await title(db,pass.project,renamed.number)===renamed.title||undefined,'rename',15_000).then(()=>true,()=>false);
  const reported=await until(async()=>(await db.pool.query(`SELECT FROM peer_project_reports WHERE site_id=$1 AND remote_id=$2
    AND reason='invalid-record'`,[pass.site,parent])).rowCount||undefined,'report',40_000).then(()=>true,()=>false);
  // A record given up on may stay queued for a read an hour later; nothing may be due sooner.
  const queue=async()=>(await db.pool.query<{row:{remote_id:string;ready_at?:string}}>(`SELECT to_jsonb(q) AS row FROM peer_project_issue_retries q
    WHERE site_id=$1 AND ready`,[pass.site])).rows.map(({row})=>row).filter(row=>!(Date.parse(row.ready_at??'')>Date.now()+60_000));
  const drained=await until(async()=>(await queue()).length?undefined:true,'queue',20_000).then(()=>true,()=>false);
  const calm=await settled(db,sourceSite,10_000).then(()=>true,()=>false);
  const afterSettle=reads();
  await new Promise(resolve=>setTimeout(resolve,5000));
  const later=reads()-afterSettle;
  const left=await queue();
  t.diagnostic('reads='+String(afterSettle-before)+' later='+String(later)+' delivered='+String(delivered)+' reported='+String(reported)+
    ' settled='+String(calm)+' queue='+JSON.stringify(left));
  assert.ok(delivered,'an ordinary source change must arrive while a placement waits for its records');
  assert.ok(reported,'the unresolved placement must be reported');
  assert.ok(drained && calm && afterSettle-before<=12 && later===0,
    `the re-reads must stop: ${String(afterSettle-before)} reads, ${String(later)} in 5 s after, settled=${String(calm)}, queue=${JSON.stringify(left)}`);
}

async function youtrackSite(t:TestContext) {
  withWebhookEnv(t);
  const parent=youtrackIssue(1,{summary:'Склад Б',fields:{state:states.open,type:types.task}});
  const subtask=youtrackIssue(2,{summary:'Пересчитать склад Б',parent});
  const other=youtrackIssue(3,{summary:'Ревизия',fields:{state:states.open,type:types.task}});
  const source:YouTrackSource={issues:[parent,subtask,other],comments:new Map(),workItems:new Map(),attachments:new Map(),files:new Map(),
    sprintIssues:[],status:200,calls:[]};
  const base=await youtrackFixture(t,source);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',{provider:'youtrack',name:'Склад YouTrack',baseUrl:'https://youtrack.example/youtrack'}),201);
  await f.db.pool.query('UPDATE peer_sites SET base_url=$2 WHERE id=$1',[site.id,base]);
  await response(await f.request(f.admin,sites+'/'+site.id+'/sync','PUT',{enabled:false,version:0,syncComments:false,syncAttachments:false,statuses:[],actorId:null,
    credential:{kind:'token',token:'perm:warehouse.reader'}}),200);
  await response(await f.request(f.admin,sites+'/'+site.id+'/project-sync/start','POST',{remoteProject:youtrackProject.id,mapping:{statuses:{},types:{},priorities:{},people:{}}}),200);
  const pass=await settled(f.db,site.id);
  assert.deepEqual(await levels(f.db,pass.project),[[1,'standard',null],[2,'subtask',1],[3,'standard',null]]);
  // Promoting the parent to an epic would make the subtask standard work, which only the subtask's own read can confirm.
  const promote=()=>{
    source.issues[0]=youtrackIssue(1,{summary:parent.summary,updated:Date.parse(served),fields:{state:states.open,type:types.epic}});
    return wake(f.db,site.id);
  };
  const reads=()=>source.calls.filter(call=>call.path==='/api/issues/'+subtask.id || call.path==='/api/issues/'+subtask.idReadable).length;
  const rename=async()=>{
    source.issues[2]=youtrackIssue(3,{summary:'Ревизия после пересчёта',updated:Date.parse(served)+1000,fields:{state:states.open,type:types.task}});
    await wake(f.db,site.id);
  };
  return {f,site,pass,source,parent,subtask,promote,reads,rename,renamed:{number:3,title:'Ревизия после пересчёта'}};
}

// YouTrack reads one issue at a time: a server error on the subtask answers 500 on every read, so the queue cannot read it.
test('a promotion whose subtask keeps failing to read in YouTrack settles with a report',async t=>{
  const {f,site,pass,source,parent,subtask,promote,reads,rename,renamed}=await youtrackSite(t);
  source.failing=new Set([subtask.id]);
  await promote();
  await until(async()=>reads()>0||undefined,'the subtask must be read again',15_000);
  await assertBounded(t,f.db,site.id,pass,reads,rename,renamed,parent.id);
});

// The subtask reads fine, but Taskcup rejects writing it (a validator of the destination project), so every read of the pair
// writes the parent alone. The queue must back off, give up with a report, and leave the ordinary changes flowing.
test('a promotion whose subtask Taskcup keeps rejecting backs off and is reported',async t=>{
  const {f,site,pass,parent,promote,reads,rename,renamed}=await youtrackSite(t);
  const {rows:[child]}=await f.db.pool.query<{id:string}>('SELECT id FROM issues WHERE project_id=$1 AND number=2',[pass.project]);
  const update=Issues.prototype.update;
  t.mock.method(Issues.prototype,'update',function(this:Issues,...args:Parameters<Issues['update']>) {
    const target=args[1];
    if ((typeof target==='string'?target:target.id)===child!.id) throw new ApiError(422,'VALIDATION_FAILED','Rejected by a field validator');
    return update.apply(this,args as never);
  });
  await promote();
  await until(async()=>reads()>0||undefined,'the subtask must be read again',15_000);
  await assertBounded(t,f.db,site.id,pass,reads,rename,renamed,parent.id);
});

// Azure DevOps reads queued work items in one batch. A work item the batch leaves out (here: its title is not text, so the
// record cannot be read) is not in the source in a usable form; its parent's promotion is refused and reported.
test('a promotion whose task the Azure batch read keeps leaving out settles with a report',async t=>{
  withWebhookEnv(t);
  const fixture=await azureDevOpsFixture(t);
  const connect=AzureDevOpsClient.connect.bind(AzureDevOpsClient);
  t.mock.method(AzureDevOpsClient,'connect',(...args:Parameters<typeof AzureDevOpsClient.connect>)=>
    connect(args[0],{...args[1],baseUrl:fixture.base},args[2],args[3]));
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',{provider:'azure-devops',name:'Fabrikam',baseUrl:'https://dev.azure.com/fabrikam'}),201);
  const path=sites+'/'+site.id,action=path+'/project-sync',selection={remoteProject:azureProject.id};
  fixture.state.items.push(workItemRow(fixture.base,201,'Issue','Склад Б'),workItemRow(fixture.base,202,'Task','Пересчитать склад Б',{parent:201}));
  await response(await f.request(f.admin,path+'/sync','PUT',{version:0,enabled:false,syncComments:false,syncAttachments:false,
    statuses:[],actorId:null,credential:{kind:'token',token}}),200);
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,action+'/preview','POST',selection),200);
  const priority=preview.targets.priorities[0]!.id;
  await response(await f.request(f.admin,action+'/start','POST',{...selection,confirmUnrestricted:true,mapping:{types:{},statuses:{},people:{},
    priorities:Object.fromEntries(preview.options.priorities.map(value=>[value.id,priority]))}}),200);
  const pass=await settled(f.db,site.id);
  assert.deepEqual((await levels(f.db,pass.project)).filter(row=>Number(row[0])>200),[[201,'standard',null],[202,'subtask',201]]);

  const state=fixture.state;
  state.now=new Date(state.now.getTime()+60_000);
  const changed=state.now.toISOString();
  const promoted=state.items.find(item=>item.id===201)!,broken=state.items.find(item=>item.id===202)!;
  promoted.fields={...promoted.fields,'System.WorkItemType':'Epic','System.ChangedDate':changed};
  broken.fields={...broken.fields,'System.Title':4711 as unknown as string,'System.ChangedDate':changed};
  await wake(f.db,site.id);
  await until(async()=>(await f.db.pool.query(`SELECT FROM peer_project_reports WHERE site_id=$1 AND remote_id='202'`,[pass.site])).rowCount||undefined,
    'the broken task must be reported',15_000);
  const reads=()=>state.wiql.filter(query=>/IN \([^)]*202/u.test(query)).length;
  await assertBounded(t,f.db,site.id,pass,reads,async()=>{
    const other=state.items.find(item=>item.id===101)!;
    state.now=new Date(state.now.getTime()+60_000);
    other.fields={...other.fields,'System.Title':'Склад после ревизии','System.ChangedDate':state.now.toISOString()};
    await wake(f.db,site.id);
  },{number:101,title:'Склад после ревизии'},'201');
});
