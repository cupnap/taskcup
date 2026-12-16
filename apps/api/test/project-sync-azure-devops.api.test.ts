import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {text as readText} from 'node:stream/consumers';
import type {ProjectSyncPreview} from '@taskcup/shared';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {connectAzureDevOpsProjectSource} from '../src/modules/peer-sync/providers/azure-devops-project';
import {AzureDevOpsClient} from '../src/modules/peer-sync/providers/azure-devops-http';
import {azureProjectKey} from '../src/modules/peer-sync/providers/azure-devops-projects';
import {SourceFailure,type SourceIssue} from '../src/modules/peer-sync/project-source';
import {issueFixture,response} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {attachmentId,azureDevOpsFixture,azureProject,fileBytes,jamal,polina,token,workItemRow} from './fixtures/project-source-azure-devops';

const docs='https://learn.microsoft.com/en-us/rest/api/azure/devops/';
const project={id:azureProject.id,key:'FF',name:azureProject.name};
const start={page:null,watermark:null};

async function directSource(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const fixture=await azureDevOpsFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,provider:'azure-devops',baseUrl:fixture.base,version:1,available:true,oauthPeerId:null};
  const source=await connectAzureDevOpsProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token},new AbortController().signal);
  return {source,...fixture};
}

function available(issue:SourceIssue|undefined) {
  if (issue?.availability!=='available') throw Error('expected an available work item');
  return issue;
}

test('Azure DevOps project names become stable Taskcup keys',()=>{
  assert.equal(azureProjectKey({id:azureProject.id,name:'Fabrikam Fiber'}),'FF');
  assert.equal(azureProjectKey({id:azureProject.id,name:'TestGit'}),'TESTGIT');
  assert.equal(azureProjectKey({id:azureProject.id,name:'Fabrikam-Fiber-Git',abbreviation:'fab'}),'FAB');
  assert.equal(azureProjectKey({id:azureProject.id,name:'Склад'}),'ADO6CE954B');
  assert.equal(azureProjectKey({id:azureProject.id,name:'Fabrikam Fiber',abbreviation:'ff_ops'}),'FF','the suggested key passes the default key format');
});

test(docs+'wit/wiql and wit/work-items read work items with hierarchy, links, tags and attachments',async t=>{
  const {source,state}=await directSource(t);
  const projects=await source.projects(null);
  assert.deepEqual(projects.items.map(row=>[row.key,row.name]),[['FF','Fabrikam Fiber'],['ADOEB6E465','Склад']]);
  assert.equal(projects.next,null);
  const environment=await source.environment!(project);
  assert.deepEqual(environment.types?.map(type=>[type.id,type.level]),[['Epic','epic'],['Epic:standard','standard'],['Epic:subtask','subtask'],
    ['Issue','standard'],['Issue:subtask','subtask'],['Task','subtask'],['Task:standard','standard']]);
  assert.deepEqual(environment.statuses?.map(status=>[status.id,status.category]),[['To Do','todo'],['Doing','in-progress'],['Done','done']]);
  assert.deepEqual(environment.fields?.map(field=>[field.id,field.kind,field.service]),
    [['Microsoft.VSTS.Scheduling.Effort','number','estimate'],['Custom.Customer','text',undefined]]);
  assert.deepEqual(environment.components,[{id:'126391',name:'Web'}]);
  assert.deepEqual(environment.sprints?.map(sprint=>[sprint.id,sprint.name,sprint.state]),[['126392','Sprint 1','closed']]);
  const page=await source.issues(project,start,{projectKey:project.key,environment});
  assert.deepEqual(page.items.map(issue=>issue.key),['FF-101','FF-102','FF-103'],'a work item of another project is not read');
  assert.equal(page.next,null);
  assert.equal(page.watermark,String(state.now.getTime()));
  const [epic,issue,task]=page.items.map(available);
  assert.equal(epic!.parent,null);
  assert.deepEqual(issue!.parent,{id:'101',key:'FF-101'});
  assert.deepEqual(task!.parent,{id:'102',key:'FF-102'});
  assert.deepEqual(issue!.labels,['stock','inventory count']);
  assert.deepEqual(issue!.priority,{id:'2',name:'2'});
  assert.equal(issue!.dueDate,'2025-02-03');
  assert.deepEqual([issue!.comments,issue!.attachments,issue!.worklogs],[2,1,0]);
  assert.deepEqual(issue!.author,{id:jamal.id,name:jamal.displayName,active:true,email:jamal.uniqueName});
  assert.deepEqual(issue!.assignee,{id:polina.id,name:polina.displayName,active:true,email:polina.uniqueName});
  assert.deepEqual(issue!.links,[{type:{id:'System.LinkTypes.Related',name:'Related'},inward:false,other:{id:'103',key:'FF-103'}}]);
  assert.deepEqual(issue!.environment?.components,['126391']);
  assert.deepEqual(issue!.environment?.sprints,['126392']);
  assert.equal(issue!.environment?.fields?.['Custom.Customer'],'Contoso');
  assert.equal(issue!.environment?.fields?.['Microsoft.VSTS.Scheduling.Effort'],null,'an absent field is empty');
  assert.match(issue!.description.text,/Сверить накладные, @Jamal Hartnett/u);
  assert.ok(issue!.description.warnings.includes('unmapped-attachment'));
  assert.ok(state.wiql.every(query=>query.includes('[System.TeamProject] = @project') && !query.includes('ChangedDate')));
  assert.ok(state.authorization.every(value=>value==='Basic '+Buffer.from(':'+token).toString('base64')));
});

test(docs+'wit/work-items keeps a parent from another project outside the transfer',async t=>{
  const {source,state,base}=await directSource(t);
  state.items.push(workItemRow(base,105,'Issue','Поставка из портфеля',{parent:104}));
  const page=await source.issues(project,start,{projectKey:project.key});
  const story=available(page.items.find(issue=>issue.id==='105'));
  assert.deepEqual(story.parent,{id:'104',key:'#104'},'the parent of another project is not a key of this project');
  assert.deepEqual(story.type,{id:'Issue',name:'Issue'},'a work item under an outside parent stays at the top');
  const [read]=await source.readIssues!(project,[{id:'105',key:'FF-105'}],{projectKey:project.key})??[];
  assert.deepEqual(available(read).parent,{id:'104',key:'#104'});
});

test(docs+'wit/work-items places any work type under any parent one level below it',async t=>{
  const {source,state,base}=await directSource(t);
  state.items.push(workItemRow(base,106,'Task','Проверить весы'),workItemRow(base,107,'Issue','Уточнить остатки',{parent:102}),
    workItemRow(base,108,'Task','Снять полку',{parent:103}));
  const environment=await source.environment!(project);
  assert.deepEqual(environment.types?.filter(type=>type.id.includes(':')).map(type=>[type.id,type.name,type.level]),
    [['Epic:standard','↳ Epic','standard'],['Epic:subtask','↳↳ Epic','subtask'],['Issue:subtask','↳ Issue','subtask'],['Task:standard','↑ Task','standard']]);
  const page=await source.issues(project,start,{projectKey:project.key,environment});
  const placed=Object.fromEntries(page.items.map(available).map(issue=>[issue.id,[issue.type.id,issue.parent?.key??null]]));
  assert.deepEqual(placed,{'101':['Epic',null],'102':['Issue','FF-101'],'103':['Task','FF-102'],'106':['Task:standard',null],
    '107':['Issue:subtask','FF-102'],'108':['Task','FF-102']},'a task without a parent is top-level work and a subtask of a subtask hangs from its parent');
});

test(docs+'wit/work-items reads a due date picked at midnight in the user\'s time zone as that day',async t=>{
  const {source,state}=await directSource(t);
  const item=state.items.find(row=>row.id===102)!;
  const due=async(value:string)=>{
    item.fields['Microsoft.VSTS.Scheduling.DueDate']=value;
    const [issue]=await source.readIssues!(project,[{id:'102',key:'FF-102'}],{projectKey:project.key})??[];
    return available(issue).dueDate;
  };
  assert.equal(await due('2025-02-02T21:00:00Z'),'2025-02-03','midnight in UTC+3');
  assert.equal(await due('2025-02-03T05:00:00Z'),'2025-02-03','midnight in UTC-5');
  assert.equal(await due('2025-02-03T00:00:00Z'),'2025-02-03','a date written at UTC midnight');
});

test(docs+'wit/comments and wit/attachments read details and verify attachment bytes',async t=>{
  const {source,state}=await directSource(t);
  const issue={id:'102',key:'FF-102'};
  const comments=await source.details(project,issue,'comment',null,{projectKey:project.key});
  assert.deepEqual(comments.items.map(row=>row.kind==='comment' && [row.id,row.body.text,row.restricted,row.author?.id]),
    [['44','Перенёс в правильную область',false,jamal.id],['45','Полина возьмёт задачу, waybill.txt',false,jamal.id]]);
  assert.equal(comments.next,null);
  const files=await source.details(project,issue,'attachment',null,{projectKey:project.key});
  assert.deepEqual(files.items.map(row=>row.kind==='attachment' && [row.id,row.name,row.size,row.mediaType]),
    [[attachmentId,'waybill.txt',fileBytes.length,'text/plain']]);
  assert.deepEqual((await source.details(project,issue,'worklog',null,{projectKey:project.key})).items,[]);
  const references:string[]=[];
  assert.equal(await readText(await source.attachment(project,issue,attachmentId,1024,reference=>references.push(reference))),'cargo');
  assert.deepEqual(references,[attachmentId]);
  assert.equal(state.downloads,1);
  await assert.rejects(source.attachment(project,issue,attachmentId,2),(error:unknown)=>error instanceof SourceFailure && error.reason==='invalid-response');
  assert.deepEqual([...await source.hiddenDetailIds!(project,issue,'comment',['44','46'])],['46']);
  const people=await source.people(project,null);
  assert.deepEqual(people.items.map(person=>person.id).sort(),[jamal.id,polina.id].sort());
  const moved=await source.readIssues!(project,[{id:'104',key:'FF-104'},{id:'103',key:'FF-103'}],{projectKey:project.key});
  assert.deepEqual(moved?.map(row=>[row.id,row.availability]),[['103','available']],'a work item of another project is left out');
  await assert.rejects(source.readIssue!(project,{id:'104',key:'FF-104'},{projectKey:project.key}),
    (error:unknown)=>error instanceof SourceFailure && error.reason==='unavailable');
});

test(docs+'wit/wiql catches up changes after the first run on the server clock',async t=>{
  const {source,state}=await directSource(t);
  const first=await source.issues(project,start,{projectKey:project.key});
  const changed=state.items.find(item=>item.id===103)!;
  state.now=new Date(state.now.getTime()+60_000);
  changed.fields={...changed.fields,'System.Title':'Пересчитать паллеты','System.ChangedDate':state.now.toISOString()};
  const delta=await source.changes(project,{page:null,watermark:first.watermark},{projectKey:project.key});
  assert.match(state.wiql.at(-1)!,/\[System\.ChangedDate\] >= '2025-01-20T09:55:00\.000Z'/u);
  assert.deepEqual(delta.items.map(issue=>issue.id),['103']);
  assert.equal(available(delta.items[0]).title,'Пересчитать паллеты');
  assert.equal(delta.watermark,String(state.now.getTime()));
});

test('https://learn.microsoft.com/en-us/azure/devops/integrate/concepts/rate-limits turns 429 Retry-After into a timed retry',async t=>{
  const {source,state}=await directSource(t);
  state.status=429;
  await assert.rejects(source.projects(null),(error:unknown)=>error instanceof SourceFailure && error.reason==='retry' && error.retryAfterMs===17_000);
  await assert.rejects(source.issues(project,start,{projectKey:project.key}),(error:unknown)=>error instanceof SourceFailure && error.reason==='retry');
});

test(docs+'core/projects reports a rejected personal access token as missing authorization',async t=>{
  const {source,state}=await directSource(t);
  state.status=401;
  await assert.rejects(source.projects(null),(error:unknown)=>error instanceof SourceFailure && error.reason==='authorization');
  state.status=203;
  await assert.rejects(source.projects(null),(error:unknown)=>error instanceof SourceFailure && error.reason==='authorization');
  state.status=403;
  await assert.rejects(source.environment!(project),(error:unknown)=>error instanceof SourceFailure && error.reason==='unavailable');
});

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

test('Azure DevOps sites accept a personal access token and refuse issue pairing',async t=>{
  const f=await connectedSite(t);
  const settings={version:0,syncComments:true,syncAttachments:true,statuses:[],actorId:null};
  await response(await f.request(f.admin,f.path+'/sync','PUT',{...settings,enabled:false,
    credential:{kind:'token',token,email:'connector@example.test'}}),400);
  await response(await f.request(f.admin,f.path+'/sync','PUT',{...settings,enabled:false,
    credential:{kind:'jira-oauth',clientId:'client',clientSecret:'secret'}}),400);
  await response(await f.request(f.admin,f.path+'/sync','PUT',{...settings,enabled:false,credential:{kind:'token',token}}),200);
  const {configuration}=await response<{configuration:{version:number}}>(await f.request(f.admin,f.path+'/sync'),200);
  await response(await f.request(f.admin,f.path+'/sync','PUT',{...settings,version:configuration.version,enabled:true,actorId:f.admin.id}),409);
  const available=await response<{items:{id:string}[]}>(await f.request(f.admin,'/projects/'+f.main.id+'/peer-sites/available'),200);
  assert.deepEqual(available.items,[],'remote issue links point to Jira and Taskcup sites only');
});

test('Azure DevOps transfers a whole project with hierarchy, comments, files and people, then catches up changes',async t=>{
  const f=await connectedSite(t);
  await response(await f.request(f.admin,f.path+'/sync','PUT',{version:0,enabled:false,syncComments:true,syncAttachments:true,
    statuses:[],actorId:null,credential:{kind:'token',token}}),200);
  const projects=await response<{items:{id:string;key:string;name:string}[]}>(await f.request(f.admin,f.action+'/projects'),200);
  assert.deepEqual(projects.items.find(row=>row.id===azureProject.id),{id:azureProject.id,key:'FF',name:azureProject.name});
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,f.action+'/preview','POST',f.selection),200);
  assert.deepEqual([preview.counts.issues,preview.counts.comments,preview.counts.attachments,preview.counts.worklogs],[3,2,1,0]);
  assert.deepEqual(preview.options.people.map(person=>person.id).sort(),[jamal.id,polina.id].sort());
  const priority=preview.targets.priorities[0]!.id;
  const mapping={types:{},statuses:{},people:{[jamal.id]:f.admin.id},
    priorities:Object.fromEntries(preview.options.priorities.map(value=>[value.id,priority]))};
  await response(await f.request(f.admin,f.action+'/start','POST',{...f.selection,confirmUnrestricted:true,mapping}),200);
  const settled=()=>until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{site:string;project:string}>(`SELECT p.site_id AS site,s.project_id AS project
      FROM peer_project_passes p JOIN peer_sites s ON s.id=p.site_id
      WHERE p.source_site_id=$1 AND p.phase='changes' AND p.state='running' AND p.lease IS NULL AND p.ready_at>clock_timestamp()
        AND NOT EXISTS(SELECT FROM peer_project_detail_pages d WHERE d.site_id=p.site_id)`,[f.site.id]);
    return row;
  },'the transfer must finish its first run',20_000);
  const pass=await settled();
  const {rows:issues}=await f.db.pool.query<{number:number;title:string;level:string;parent:number|null;labels:string[];due:string|null}>(`
    SELECT i.number,i.title,c.level,p.number AS parent,i.labels,to_char(i.due_date,'YYYY-MM-DD') AS due FROM issues i
    JOIN issue_types t ON t.id=i.type_id JOIN issue_type_catalogue c ON c.id=t.catalogue_id LEFT JOIN issues p ON p.id=i.parent_id
    WHERE i.project_id=$1 ORDER BY i.number`,[pass.project]);
  assert.deepEqual(issues,[
    {number:101,title:'Склад',level:'epic',parent:null,labels:[],due:null},
    {number:102,title:'Пересчитать запас',level:'standard',parent:101,labels:['stock','inventory count'],due:'2025-02-03'},
    {number:103,title:'Посчитать паллеты',level:'subtask',parent:102,labels:[],due:null},
  ]);
  const {rows:comments}=await f.db.pool.query<{body:string;author:string}>(`SELECT c.body,c.author_id AS author FROM issue_comments c
    JOIN issues i ON i.id=c.issue_id WHERE i.project_id=$1 AND i.number=102 ORDER BY c.created_at`,[pass.project]);
  assert.deepEqual(comments.map(row=>row.author),[f.admin.id,f.admin.id]);
  assert.match(comments[0]!.body,/Перенёс в правильную область/u);
  const {rows:[file]}=await f.db.pool.query<{local:string}>(`SELECT r.local_id AS local FROM peer_sync_items r
    JOIN peer_sync_bindings b ON b.id=r.binding_id WHERE b.site_id=$1 AND r.kind='attachment' AND r.remote_id=$2`,[pass.site,attachmentId]);
  assert.ok(file,'the attachment is downloaded');
  const {rows:components}=await f.db.pool.query<{name:string}>(`SELECT c.name FROM issue_components x JOIN project_components c ON c.id=x.component_id
    JOIN issues i ON i.id=x.issue_id WHERE i.project_id=$1 AND i.number=102`,[pass.project]);
  assert.deepEqual(components,[{name:'Web'}]);
  const card=await response<{description:string}>(await f.request(f.admin,'/issues/FF-102'),200);
  assert.match(card.description,/Сверить/u);

  const changed=f.state.items.find(item=>item.id===103)!;
  f.state.now=new Date(f.state.now.getTime()+60_000);
  changed.fields={...changed.fields,'System.Title':'Пересчитать паллеты','System.ChangedDate':f.state.now.toISOString(),'System.State':'Doing'};
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=statement_timestamp() WHERE source_site_id=$1',[f.site.id]);
  await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{title:string}>('SELECT title FROM issues WHERE project_id=$1 AND number=103',[pass.project]);
    return row?.title==='Пересчитать паллеты'?row:undefined;
  },'the catch-up must apply the changed work item',20_000);
  assert.ok(f.state.wiql.some(query=>query.includes("[System.ChangedDate] >= '2025-01-20T09:55:00.000Z'")));
});

test('Azure DevOps transfers tasks without a parent, work under the same level and parents of other projects',async t=>{
  const f=await connectedSite(t);
  f.state.items.push(workItemRow(f.base,105,'Issue','Поставка из портфеля',{parent:104}),workItemRow(f.base,106,'Task','Проверить весы'),
    workItemRow(f.base,107,'Issue','Уточнить остатки',{parent:102}),workItemRow(f.base,108,'Task','Снять полку',{parent:103}));
  await response(await f.request(f.admin,f.path+'/sync','PUT',{version:0,enabled:false,syncComments:false,syncAttachments:false,
    statuses:[],actorId:null,credential:{kind:'token',token}}),200);
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,f.action+'/preview','POST',f.selection),200);
  const priority=preview.targets.priorities[0]!.id;
  const mapping={types:{},statuses:{},people:{},priorities:Object.fromEntries(preview.options.priorities.map(value=>[value.id,priority]))};
  await response(await f.request(f.admin,f.action+'/start','POST',{...f.selection,confirmUnrestricted:true,mapping}),200);
  const pass=await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{site:string;project:string}>(`SELECT p.site_id AS site,s.project_id AS project
      FROM peer_project_passes p JOIN peer_sites s ON s.id=p.site_id
      WHERE p.source_site_id=$1 AND p.phase='changes' AND p.state='running' AND p.lease IS NULL AND p.ready_at>clock_timestamp()`,[f.site.id]);
    return row;
  },'the transfer must finish its first run',20_000);
  const {rows:issues}=await f.db.pool.query<{number:number;level:string;parent:number|null}>(`SELECT i.number,c.level,p.number AS parent FROM issues i
    JOIN issue_types t ON t.id=i.type_id JOIN issue_type_catalogue c ON c.id=t.catalogue_id LEFT JOIN issues p ON p.id=i.parent_id
    WHERE i.project_id=$1 ORDER BY i.number`,[pass.project]);
  assert.deepEqual(issues.map(row=>[row.number,row.level,row.parent]),[[101,'epic',null],[102,'standard',101],[103,'subtask',102],
    [105,'standard',null],[106,'standard',null],[107,'subtask',102],[108,'subtask',102]]);
  const {rows:reports}=await f.db.pool.query<{remote:string;reason:string}>(`SELECT remote_id AS remote,reason FROM peer_project_reports
    WHERE site_id=$1 AND reason IN ('invalid-record','missing-parent') ORDER BY remote_id`,[pass.site]);
  assert.deepEqual(reports,[],'no work item waits for a parent or fails its placement');
});

test('Azure DevOps reports a revoked token when listing projects',async t=>{
  const f=await connectedSite(t);
  await response(await f.request(f.admin,f.path+'/sync','PUT',{version:0,enabled:false,syncComments:true,syncAttachments:true,
    statuses:[],actorId:null,credential:{kind:'token',token}}),200);
  f.state.status=401;
  const denied=await response<{error:{code:string}}>(await f.request(f.admin,f.action+'/projects'),409);
  assert.equal(denied.error.code,'PROJECT_SOURCE_AUTHORIZATION');
  f.state.status=429;
  const busy=await response<{error:{code:string}}>(await f.request(f.admin,f.action+'/projects'),503);
  assert.equal(busy.error.code,'PROJECT_SOURCE_UNAVAILABLE');
});
