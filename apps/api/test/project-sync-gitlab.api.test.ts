import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {Logger} from '@nestjs/common';
import {test,type TestContext} from 'node:test';
import {buffer,text as readText} from 'node:stream/consumers';
import {documentReferences,type ProjectSyncMapping,type ProjectSyncPreview,type ProjectSyncReportPage,type RichDocument} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {connectGitLabProjectSource} from '../src/modules/peer-sync/providers/gitlab-project';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {gitlabDocs,gitlabProjectFixture,image,missingSecret,privateSecret,secret,sourceProject,unsizedSecret} from './fixtures/project-source-gitlab';

const token={kind:'token' as const,token:'gitlab-read-api'};
const context={projectKey:sourceProject.key};
const start={watermark:null,page:null};
const fileId=(value:string)=>'upload-'+createHash('sha256').update(value).digest('hex').slice(0,40);
const parentIdentity={id:'501',key:'WAREHOUSE-1'};

async function connect(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const {base,state}=await gitlabProjectFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:base,provider:'gitlab',version:1,available:true,oauthPeerId:null};
  const source=await connectGitLabProjectSource(local.app.get(PeerSyncStore),site,token,new AbortController().signal);
  return {source,state,store:local.app.get(PeerSyncStore),site};
}

async function transfer(t:TestContext,prepare?:(state:Awaited<ReturnType<typeof gitlabProjectFixture>>['state'])=>void) {
  withWebhookEnv(t);
  const {base,state}=await gitlabProjectFixture(t);
  prepare?.(state);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string}>(await f.request(f.admin,sites,'POST',{provider:'gitlab',name:'Warehouse GitLab',baseUrl:'https://gitlab.example'}),201);
  await f.db.pool.query('UPDATE peer_sites SET base_url=$2 WHERE id=$1',[site.id,base]);
  const path=sites+'/'+site.id;
  await response(await f.request(f.admin,path+'/sync','PUT',{enabled:false,version:0,syncComments:true,syncAttachments:true,syncWorklogs:true,
    statuses:[],actorId:null,credential:token}),200);
  const action=path+'/project-sync',selection={remoteProject:sourceProject.id};
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,action+'/preview','POST',selection),200);
  const mapping:ProjectSyncMapping={statuses:{},types:{},priorities:{},people:{}};
  for (const kind of ['statuses','types','priorities'] as const) for (const value of preview.options[kind]) {
    const match=value.suggested??(value.requiresMapping?undefined:preview.targets[kind].find(entry=>entry.name.toLowerCase()===value.name.toLowerCase())?.id);
    if (match) mapping[kind][value.id]=match;
  }
  await response(await f.request(f.admin,action+'/start','POST',{...selection,mapping}),200);
  const settled=()=>until(async()=>{
    const {rows:[pass]}=await f.db.pool.query<{state:string;phase:string;lease:string|null;last_problem:string|null;remaining:number}>(
      `SELECT state,phase,lease,last_problem,extract(epoch FROM ready_at-clock_timestamp())::float8 AS remaining FROM peer_project_passes p
       WHERE source_site_id=$1 AND NOT EXISTS(SELECT FROM peer_project_detail_pages d WHERE d.site_id=p.site_id)`,[site.id]);
    assert.notEqual(pass?.state,'failed','worker stopped with '+pass?.last_problem);
    return pass?.phase==='changes' && pass.state==='running' && !pass.lease && pass.remaining>10?pass:undefined;
  },'the GitLab project must finish its transfer and catch-up',20_000);
  const wake=()=>f.db.pool.query('UPDATE peer_project_passes SET ready_at=statement_timestamp() WHERE source_site_id=$1',[site.id]);
  const issues=async()=>(await f.db.pool.query<{key:string;title:string;parent:string|null;status:string;id:string}>(
    `SELECT p.key||'-'||i.number AS key,i.title,parent.number::text AS parent,s.name AS status,i.id FROM peer_project_passes pp
     JOIN peer_sync_bindings b ON b.site_id=pp.site_id JOIN issues i ON i.id=b.issue_id JOIN projects p ON p.id=i.project_id
     JOIN issue_statuses s ON s.id=i.status_id LEFT JOIN issues parent ON parent.id=i.parent_id WHERE pp.source_site_id=$1 ORDER BY i.number`,[site.id])).rows;
  return {f,state,site,action,preview,settled,wake,issues};
}

test(gitlabDocs+'issues/, notes/, issue_links/ and project_markdown_uploads/ transfer a whole project without confidential content',async t=>{
  const {f,state,preview,settled,issues}=await transfer(t);
  assert.ok(preview.options.types.some(type=>type.id==='task'),'GitLab tasks are offered as their own type');
  await settled();
  const rows=await issues();
  assert.deepEqual(rows.map(row=>[row.key,row.title,row.parent]),[
    ['WAREHOUSE-1','Recount pallets',null],['WAREHOUSE-2','Weigh the returned pallets','1']]);
  const confidential=await f.db.pool.query("SELECT FROM issues WHERE title='Supplier price dispute'");
  assert.equal(confidential.rowCount,0,'a confidential issue never reaches the destination');
  const comments=(await f.db.pool.query<{body:string}>('SELECT body FROM issue_comments WHERE issue_id=$1 ORDER BY created_at',[rows[0]!.id])).rows;
  assert.deepEqual(comments.map(row=>row.body),['Counted twice, both rows match.'],'internal and system notes stay in GitLab');
  const worklogs=(await f.db.pool.query<{seconds:number}>('SELECT seconds FROM worklog_entries WHERE issue_id=$1',[rows[0]!.id])).rows;
  assert.deepEqual(worklogs.map(row=>row.seconds),[5400]);
  const links=(await f.db.pool.query<{kind:string}>('SELECT kind FROM issue_links WHERE source_id=$1 AND target_id=$2',[rows[0]!.id,rows[1]!.id])).rows;
  assert.deepEqual(links.map(row=>row.kind),['blocks']);
  assert.ok(!state.requests.some(request=>request.includes(privateSecret)),'a file linked only from an internal note is never downloaded');
  const {rows:[file]}=await f.db.pool.query<{local:string}>(`SELECT a.local_id AS local FROM peer_sync_items a JOIN peer_sync_bindings b ON b.id=a.binding_id
    WHERE b.issue_id=$1 AND a.kind='attachment' AND a.remote_id=$2`,[rows[0]!.id,fileId(secret)]);
  assert.ok(file);
  const card=await response<{descriptionDocument:RichDocument;labels:string[]}>(await f.request(f.admin,'/issues/WAREHOUSE-1'),200);
  assert.deepEqual(documentReferences(card.descriptionDocument).mediaIds,[file.local],'the upload in the description points to the imported file');
  assert.deepEqual([...card.labels].sort(),['audit','stock']);
  const bytes=await f.request(f.admin,'/issues/WAREHOUSE-1/attachments/'+file.local);
  assert.deepEqual(Buffer.from(await bytes.arrayBuffer()),image);
  assert.ok(state.graphql.some(query=>query.includes('WorkItemWidgetHierarchy')));
});

test(gitlabDocs+'issues/#list-project-issues catches up on issues updated after the transfer',async t=>{
  const {f,state,settled,wake,issues}=await transfer(t);
  await settled();
  const before=state.issueQueries.length;
  state.issues=state.issues.map(row=>row.id===state.data.parent.id?{...row,title:'Recount pallets in aisle 4',updated_at:new Date().toISOString()}:row);
  await wake();
  await until(async()=>(await issues()).find(row=>row.title==='Recount pallets in aisle 4'),'the changed GitLab issue must reach Taskcup',20_000);
  const catchUp=state.issueQueries.slice(before);
  assert.ok(catchUp.some(query=>query.get('updated_after')),'changes are read with updated_after');
  assert.equal((await f.db.pool.query("SELECT FROM issues WHERE title='Supplier price dispute'")).rowCount,0);
});

test(gitlabDocs+'rest/troubleshooting/ maps 429 with Retry-After to a delayed retry',async t=>{
  const {source,state}=await connect(t);
  assert.deepEqual((await source.projects(null)).items,[sourceProject]);
  const first=await source.issues(sourceProject,start,context);
  assert.deepEqual(first.items.map(row=>[row.key,row.availability]),[['WAREHOUSE-1','available'],['WAREHOUSE-2','available'],['WAREHOUSE-3','restricted']]);
  for (const status of [429,503]) {
    state.status=status;
    await assert.rejects(source.issues(sourceProject,start,context),error=>error instanceof SourceFailure && error.reason==='retry' && error.retryAfterMs===17_000);
  }
  state.status=200;
  assert.equal((await source.issues(sourceProject,start,context)).items.length,3);
});

test(gitlabDocs+'rest/troubleshooting/ reports missing access as authorization or unavailability',async t=>{
  const {source,state,store,site}=await connect(t);
  const stranger=await connectGitLabProjectSource(store,site,{kind:'token',token:'revoked'},new AbortController().signal);
  await assert.rejects(stranger.projects(null),error=>error instanceof SourceFailure && error.reason==='authorization');
  for (const [status,reason] of [[401,'authorization'],[403,'unavailable'],[404,'unavailable']] as const) {
    state.status=status;
    await assert.rejects(source.issues(sourceProject,start,context),error=>error instanceof SourceFailure && error.reason===reason);
  }
  state.status=200;
  await assert.rejects(connectGitLabProjectSource(store,site,{kind:'token',token:'x',email:'operator@example.test'},new AbortController().signal),
    error=>error instanceof SourceFailure && error.reason==='authorization');
  await assert.rejects(source.readIssue!(sourceProject,{id:'999',key:'WAREHOUSE-1'},context),error=>error instanceof SourceFailure && error.reason==='unavailable');
});

test(gitlabDocs+'notes/ and graphql/reference/#timelog keep internal notes and private uploads out of the public audience',async t=>{
  const {source}=await connect(t);
  const environment=await source.environment!(sourceProject);
  assert.deepEqual(environment.fields?.map(field=>field.id),['weight','other-assignees']);
  assert.deepEqual(environment.versions?.map(version=>version.name),['Spring stocktake']);
  assert.deepEqual(environment.sprints?.map(sprint=>[sprint.id,sprint.state]),[['53','active']]);
  const [parent,task]=(await source.issues(sourceProject,start,{...context,environment})).items;
  assert.ok(parent?.availability==='available' && task?.availability==='available');
  assert.deepEqual(task.parent,parentIdentity);
  assert.deepEqual([parent.comments,parent.attachments,parent.worklogs,parent.priority?.id],[2,1,1,'UNKNOWN']);
  assert.deepEqual(parent.environment,{fixVersions:['12'],fields:{weight:3},sprints:['53']});
  assert.deepEqual(parent.assignee,{id:'2',name:'Stock Auditor (@auditor)',active:false});
  const comments=(await source.details(sourceProject,parentIdentity,'comment',null,context)).items;
  assert.deepEqual(comments.map(item=>[item.id,item.kind==='comment' && item.restricted]),[['301',false],['302',true]]);
  assert.deepEqual([...await source.hiddenDetailIds!(sourceProject,parentIdentity,'comment',['301','302','303','399'])].sort(),['302','303','399']);
  const worklogs=(await source.details(sourceProject,parentIdentity,'worklog',null,context)).items;
  assert.deepEqual(worklogs.map(item=>[item.id,item.kind==='worklog' && item.seconds,item.author?.id]),[['31',5400,'1']]);
  const files=(await source.details(sourceProject,parentIdentity,'attachment',null,context)).items;
  assert.deepEqual(files.map(item=>item.kind==='attachment' && [item.id,item.name,item.size,item.mediaType,item.restricted??false,item.issueBody??false]),[
    [fileId(secret),'scan.png',image.length,'image/png',false,true],[fileId(privateSecret),'contract.pdf',0,'application/octet-stream',true,false]]);
  assert.deepEqual(await buffer(await source.attachment(sourceProject,parentIdentity,fileId(secret),image.length)),image);
  await assert.rejects(async()=>readText(await source.attachment(sourceProject,parentIdentity,fileId(privateSecret),1024)),
    error=>error instanceof SourceFailure && error.reason==='restricted-attachment');
  assert.deepEqual((await source.people(sourceProject,null)).items.map(person=>person.id),['1','2']);
});

test(gitlabDocs+'issues/#list-project-issues keeps every issue when an earlier one is deleted between pages',async t=>{
  const {source,state}=await connect(t);
  const first=Date.parse('2025-01-17T11:24:31.123Z');
  // Issues 101-130 were created by one bulk import in the same millisecond, across the page boundary.
  state.issues=Array.from({length:150},(_,index)=>state.data.issue(9000+index,index+1,{title:'Pallet '+String(index+1),
    created_at:new Date(first+Math.min(index,100)*1000+Math.max(0,index-129)*1000).toISOString(),updated_at:new Date(first).toISOString()}));
  const expected=state.issues.filter(row=>row.iid!==7).map(row=>String(row.id)).sort();
  state.afterIssuePage=page=>{if (page===1) state.issues=state.issues.filter(row=>row.iid!==7);};
  const seen:string[]=[];
  let page:string|null=null;
  do {
    const result:Awaited<ReturnType<typeof source.issues>>=await source.issues(sourceProject,{page,watermark:null},{...context,previewDetails:true});
    seen.push(...result.items.map(row=>row.id));
    page=result.next;
  } while (page!==null);
  assert.deepEqual([...new Set(seen)].filter(id=>id!==String(9006)).sort(),expected,'a deletion does not shift a later issue past the scan');
  state.issues=Array.from({length:150},(_,index)=>state.data.issue(9000+index,index+1,{title:'Pallet '+String(index+1),
    created_at:new Date(first+index*1000).toISOString(),updated_at:new Date(first).toISOString()}));
  state.afterIssuePage=page=>{if (page===1) state.issues=state.issues.filter(row=>row.iid!==7);};
  const inventory=await source.cutoverIssueIds!(sourceProject);
  assert.deepEqual(expected.filter(id=>!inventory.has(id)),[],'the cutover inventory misses no remaining issue');
});

test('https://docs.gitlab.com/api/graphql/reference/#workitem an unreadable parent of one task does not stop the page',async t=>{
  const {source,state}=await connect(t);
  state.hiddenWorkItems=[state.data.task.id];
  const page=await source.issues(sourceProject,start,context);
  assert.deepEqual(page.items.map(row=>[row.key,row.availability]),[['WAREHOUSE-1','available'],['WAREHOUSE-3','restricted']]);
  assert.deepEqual(page.problems?.map(problem=>[problem.id,problem.reason]),[[String(state.data.task.id),'invalid-record']],
    'the task waits for a readable hierarchy instead of losing its parent');
});

test('https://docs.gitlab.com/api/graphql/reference/#timelog an entry without spentAt counts from its creation',async t=>{
  const {source,state}=await connect(t);
  state.data.timelog.spentAt=null;
  const worklogs=await source.details(sourceProject,parentIdentity,'worklog',null,context);
  assert.deepEqual(worklogs.items.map(item=>item.kind==='worklog' && [item.id,item.started,item.seconds]),[['31',state.data.timelog.createdAt,5400]]);
  assert.deepEqual(worklogs.problems,[]);
});

// https://docs.gitlab.com/user/project/issues/multiple_assignees_for_issues/ (Premium): `assignees` lists everyone, `assignee` only the first.
test(gitlabDocs+'issues/ names the assignees beyond the first that have no Taskcup account',async t=>{
  const {f,preview,action,settled,issues}=await transfer(t,({data})=>{Object.assign(data.parent,{assignees:[data.auditor,data.planner]});});
  await settled();
  assert.deepEqual(preview.fields?.filter(field=>field.id==='other-assignees').map(({kind,used,action})=>[kind,used,action]),[['users',1,'create']]);
  const report=await response<ProjectSyncReportPage>(await f.request(f.admin,action+'/report?remoteProject='+sourceProject.id),200);
  assert.deepEqual(report.items.filter(row=>row.reason==='other-assignees').map(row=>[row.issueKey,row.values]),
    [['WAREHOUSE-1',['Warehouse Planner (@planner)']]]);
  assert.deepEqual((await issues()).map(row=>row.key),['WAREHOUSE-1','WAREHOUSE-2']);
});

test(gitlabDocs+'iterations/ finished iterations become completed sprints with their dates and issues',async t=>{
  const {f,action,settled,issues}=await transfer(t,state=>{
    const {data}=state;
    data.iterations.unshift(data.closedIteration);
    state.issues.push(data.issue(504,4,{title:'Repair the dock scale',state:'closed',closed_at:'2025-01-10T09:12:00.000Z',closed_by:data.planner,
      iteration:data.closedIteration}));
  });
  await settled();
  const {rows:sprints}=await f.db.pool.query(`SELECT s.name,s.status,s.start_date::text AS start,s.end_date::text AS "end",s.completed_at AS completed,
    array(SELECT i.number FROM board_imported_sprint_members m JOIN issues i ON i.id=m.issue_id WHERE m.sprint_id=s.id ORDER BY i.number) AS issues
    FROM board_sprints s JOIN projects p ON p.id=s.project_id WHERE p.key=$1 ORDER BY s.start_date`,[sourceProject.key]);
  assert.deepEqual(sprints,[
    {name:'2024-12-30 – 2025-01-12',status:'completed',start:'2024-12-30',end:'2025-01-12',completed:new Date('2025-01-12T23:59:59.999Z'),issues:[4]},
    {name:'2025-01-13 – 2025-01-26',status:'active',start:'2025-01-13',end:'2025-01-26',completed:null,issues:[1]},
  ]);
  const card=await response<{extensions:{sprintNames?:string[]}}>(await f.request(f.admin,'/issues/WAREHOUSE-4'),200);
  assert.deepEqual(card.extensions.sprintNames,['2024-12-30 – 2025-01-12']);
  assert.equal((await issues()).length,3);
  const report=await response<ProjectSyncReportPage>(await f.request(f.admin,action+'/report?remoteProject='+sourceProject.id),200);
  assert.deepEqual(report.items.filter(row=>row.sourceId.startsWith('sprint:')),[]);
});

// GitLab serves an upload to whoever knows its secret, so the secret is a credential wherever a file is only named.
test(gitlabDocs+'project_markdown_uploads/ secrets stay out of the report, its CSV file, the log and the record identifiers',async t=>{
  const logged:unknown[][]=[];
  for (const level of ['log','warn','error','debug'] as const) t.mock.method(Logger,level,(...line:unknown[])=>{logged.push(line);});
  const secrets=[secret,privateSecret,missingSecret,unsizedSecret];
  const {f,state,site,action,settled,wake,issues}=await transfer(t,({data})=>{
    Object.assign(data.parent,{description:'![scan](/uploads/'+secret+'/scan.png) [act.pdf](/uploads/'+missingSecret+'/act.pdf) '+
      '[pallets.csv](/uploads/'+unsizedSecret+'/pallets.csv)'});
  });
  await settled();
  const reports=(await f.db.pool.query<{id:string;reason:string}>(`SELECT r.remote_id AS id,r.reason FROM peer_project_reports r
    JOIN peer_project_passes p ON p.site_id=r.site_id WHERE p.source_site_id=$1 AND r.remote_id LIKE '%"attachment"%' ORDER BY r.reason`,[site.id])).rows;
  assert.deepEqual(reports.map(row=>[JSON.parse(row.id)[2],row.reason]).sort(),
    [[fileId(missingSecret),'unavailable'],[fileId(privateSecret),'restricted-attachment'],[fileId(unsizedSecret),'invalid-record']].sort(),
    'every file that was not copied is named in the report');
  const query='?remoteProject='+sourceProject.id;
  const shown=[await (await f.request(f.admin,action+'/report'+query)).text(),await (await f.request(f.admin,action+'/report.csv'+query)).text()];
  for (const text of shown) assert.ok(text.includes(fileId(missingSecret)),text);
  const files=async()=>(await f.db.pool.query<{remote:string;local:string;reference:string}>(`SELECT a.remote_id AS remote,a.local_id AS local,a.document_reference AS reference
    FROM peer_sync_items a JOIN peer_sync_bindings b ON b.id=a.binding_id WHERE b.issue_id=$1 AND a.kind='attachment'`,[(await issues())[0]!.id])).rows;
  const before=await files();
  assert.deepEqual(before.map(row=>[row.remote,row.reference]),[[fileId(secret),secret]],'the reference that embeds the file in GitLab Markdown is kept apart');
  assert.ok(logged.some(line=>JSON.stringify(line).includes(fileId(unsizedSecret))),'the rejected file is logged');
  for (const value of secrets) assert.ok(!JSON.stringify([shown,logged,reports,before.map(row=>row.remote)]).includes(value),value+' is exposed');

  state.issues=state.issues.map(row=>row.id===state.data.parent.id?{...row,title:'Recount pallets again',updated_at:new Date().toISOString()}:row);
  await wake();
  await until(async()=>(await issues()).find(row=>row.title==='Recount pallets again'),'the changed GitLab issue must reach Taskcup',20_000);
  await settled();
  assert.deepEqual(await files(),before,'a repeated pass recognizes the file it copied');
  assert.equal((await f.db.pool.query('SELECT FROM issue_attachments WHERE issue_id=$1',[(await issues())[0]!.id])).rowCount,1);
});

const foreignParent={id:9007,iid:7,project:'logistics/yard/docks'};
test('https://docs.gitlab.com/api/graphql/reference/#workitem a task of an issue in another project is transferred with its parent named',async t=>{
  const {f,settled,issues,action}=await transfer(t,state=>{state.foreignParent=foreignParent;});
  await settled();
  assert.deepEqual((await issues()).map(row=>[row.key,row.parent]),[['WAREHOUSE-1',null],['WAREHOUSE-2',null]]);
  const report=await response<ProjectSyncReportPage>(await f.request(f.admin,action+'/report?remoteProject='+sourceProject.id),200);
  assert.deepEqual(report.items.filter(row=>row.reason.endsWith('-parent')).map(row=>[row.reason,row.issueKey]),[['external-parent','WAREHOUSE-2']]);
  const {rows}=await f.db.pool.query<{title:string}>("SELECT data->'object'->>'title' AS title FROM issue_remote_links");
  assert.deepEqual(rows,[{title:'logistics/yard/docks#7'}]);
});

test('a parent in another GitLab project becomes a link to its page',async t=>{
  const {f,settled}=await transfer(t,state=>{state.foreignParent=foreignParent;});
  await settled();
  const {rows}=await f.db.pool.query<{url:string}>("SELECT data->'object'->>'url' AS url FROM issue_remote_links");
  assert.deepEqual(rows.map(row=>new URL(row.url).pathname),['/logistics/yard/docks/-/issues/7']);
});

test('https://docs.gitlab.com/user/tasks/ a task without a parent is transferred as an issue of its own',async t=>{
  const {settled,issues}=await transfer(t,state=>{state.issues.push(state.data.issue(504,4,{title:'Sweep the ramp',issue_type:'task',type:'TASK'}));});
  await settled();
  assert.deepEqual((await issues()).map(row=>[row.key,row.parent]),[['WAREHOUSE-1',null],['WAREHOUSE-2','1'],['WAREHOUSE-4',null]]);
});
