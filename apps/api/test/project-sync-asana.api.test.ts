import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {text as readText} from 'node:stream/consumers';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncMapping,ProjectSyncPreview,ProjectSyncStatus} from '@taskcup/shared';
import {SourceFailure,type SourceIssue} from '../src/modules/peer-sync/project-source';
import {ProjectSourceRegistry} from '../src/modules/peer-sync/providers/project-registry';
import {connectAsanaProjectSource} from '../src/modules/peer-sync/providers/asana-project';
import {PeerSyncStore,type Config,type StoredCredential,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {issueFixture,response} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {asanaProjectFixture,backlog,count,docs,file,label,mira,oleg,project,replaceTask,ship,sourceProject,tape} from './fixtures/project-source-asana';

const key=(gid:string)=>sourceProject.key+'_'+gid+'-1';
const person=(user:typeof mira)=>({id:user.gid,name:user.name,active:true,email:user.email});
const available=(item:SourceIssue|undefined)=>{
  assert.equal(item?.availability,'available');
  return item as Extract<SourceIssue,{availability:'available'}>;
};

async function connectSource(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const fixture=await asanaProjectFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:fixture.base,provider:'asana',version:1,available:true,oauthPeerId:null};
  const source=await connectAsanaProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token:'fixture-token'},new AbortController().signal);
  return {source,...fixture};
}

test(docs+'get-tasks-for-project and '+docs+'get-subtasks-for-task read the whole project tree with sections, fields and files',async t=>{
  const {source,state}=await connectSource(t);
  assert.deepEqual((await source.projects(null)).items[0],sourceProject);
  const environment=await source.environment!(sourceProject);
  assert.deepEqual(environment.statuses?.map(status=>[status.name,status.category]),
    [['Backlog','todo'],['In progress','todo'],['To Do','todo'],['Done','done']]);
  assert.deepEqual(environment.types?.map(type=>[type.name,type.level]),
    [['Task','standard'],['Milestone','standard'],['Approval','standard'],['Subtask','subtask']]);
  assert.deepEqual(environment.fields?.map(field=>[field.name,field.kind]),
    [['Dock','text'],['Pallets','number'],['Start date','date'],['Projects','project']]);
  const context={projectKey:sourceProject.key,environment};
  const page=await source.issues(sourceProject,{watermark:null,page:null},context);
  assert.equal(page.next,null);
  assert.ok(page.watermark);
  assert.deepEqual(page.items.map(item=>item.key),[count,label,tape,ship].map(task=>key(task.gid)));
  const [root,child,grandchild,milestone]=page.items.map(available);
  assert.deepEqual([root!.status,root!.priority,root!.type,root!.parent],
    [{id:backlog.gid,name:'Backlog'},{id:'1200000000000711',name:'High'},{id:'default_task',name:'Task'},null]);
  assert.deepEqual([root!.assignee,root!.author,root!.labels,root!.dueDate],[person(mira),person(oleg),['stock'],'2025-02-01']);
  assert.deepEqual([root!.comments,root!.attachments,root!.worklogs],[1,1,1]);
  assert.deepEqual({...root!.environment?.fields},{'1200000000000702':'Dock C','1200000000000703':12,start_on:'2025-01-20',
    projects:[{id:project.gid,name:'Winter Shipping'},{id:'1200000000000110',name:'Returns'}]});
  assert.deepEqual(root!.participants?.map(user=>user.id).sort(),[mira.gid,oleg.gid].sort());
  assert.match(root!.description.text,/@Mira Stone/u);
  assert.ok(root!.description.warnings.includes('unmapped-attachment'),'an embedded image waits for its imported file');
  for (const nested of [child!,grandchild!]) {
    assert.deepEqual([nested.type,nested.parent],[{id:'subtask',name:'Subtask'},{id:count.gid,key:key(count.gid)}]);
    assert.equal(nested.worklogs,0);
  }
  assert.deepEqual([child!.status,grandchild!.status],[{id:'incomplete',name:'To Do'},{id:'completed',name:'Done'}]);
  assert.deepEqual([milestone!.type,milestone!.status,milestone!.priority],
    [{id:'milestone',name:'Milestone'},{id:'completed',name:'Done'},{id:'1200000000000712',name:'Low'}]);
  assert.deepEqual(milestone!.links,[{type:{id:'blocks',name:'blocks'},inward:true,other:{id:count.gid,key:key(count.gid)}}]);

  state.maxPage=1;
  const first=await source.issues(sourceProject,{watermark:null,page:null},context);
  assert.deepEqual(first.items.map(item=>item.id),[count.gid,label.gid,tape.gid]);
  assert.ok(first.next);
  const second=await source.issues(sourceProject,{watermark:first.watermark,page:first.next},context);
  assert.deepEqual([second.items.map(item=>item.id),second.next,second.watermark],[[ship.gid],null,first.watermark]);
  assert.equal(state.requests.filter(request=>request.path==='/events').length,2,'only the first snapshot page opens an event window');
  assert.ok(state.requests.every(request=>request.authorization==='Bearer fixture-token'));
});

test(docs+'get-events catches up on changed tasks and restarts after an expired sync token',async t=>{
  const {source,state}=await connectSource(t);
  const context={projectKey:sourceProject.key};
  const snapshot=await source.issues(sourceProject,{watermark:null,page:null},context);
  const idle=await source.changes(sourceProject,{watermark:snapshot.watermark,page:null},context);
  assert.deepEqual([idle.items,idle.next],[[],null]);
  replaceTask(state,{...ship,name:'Ship pallets on Monday'});
  const delta=await source.changes(sourceProject,{watermark:idle.watermark,page:null},context);
  assert.deepEqual(delta.items.map(item=>available(item).title),['Ship pallets on Monday']);
  assert.notEqual(delta.watermark,idle.watermark);
  const subtask={...tape,name:'Buy wide tape'};
  replaceTask(state,subtask);
  const nested=await source.changes(sourceProject,{watermark:delta.watermark,page:null},context);
  assert.deepEqual(nested.items.map(item=>[item.id,available(item).parent?.id]),[[tape.gid,count.gid]]);
  await assert.rejects(source.changes(sourceProject,{watermark:'sync-expired',page:null},context),
    error=>error instanceof SourceFailure && error.reason==='invalid-cursor');
  await assert.rejects(source.changes(sourceProject,{watermark:null,page:null},context),
    error=>error instanceof SourceFailure && error.reason==='invalid-cursor');
  const missing=await source.readIssue!(sourceProject,{id:'1200000000000999',key:key('1200000000000999')},context);
  assert.equal(missing.availability,'unavailable');
});

test(docs+'get-stories-for-task, '+docs+'get-time-tracking-entries-for-a-task and '+docs+'get-attachments-for-object read task details',async t=>{
  const {source,state}=await connectSource(t);
  const context={projectKey:sourceProject.key};
  const issue={id:count.gid,key:key(count.gid)};
  const comments=await source.details(sourceProject,issue,'comment',null,context);
  assert.deepEqual(comments.items.map(item=>item.kind==='comment' && [item.id,item.author,item.body.text,item.restricted]),
    [['1200000000000401',person(mira),'Counted 42',false]]);
  const time=await source.details(sourceProject,issue,'worklog',null,context);
  assert.deepEqual(time.items.map(item=>item.kind==='worklog' && [item.seconds,item.started]),[[5400,'2025-01-17T00:00:00.000Z']]);
  const files=await source.details(sourceProject,issue,'attachment',null,context);
  assert.deepEqual(files.items.map(item=>item.kind==='attachment' && [item.id,item.name,item.size]),[[file.gid,'waybill.txt',5]]);
  assert.deepEqual(files.problems,[{id:'1200000000000602',reason:'external-attachment'}]);
  let reference:string|undefined;
  assert.equal(await readText(await source.attachment(sourceProject,issue,file.gid,5,value=>{reference=value;})),'cargo');
  assert.equal(reference,file.gid);
  assert.deepEqual(state.downloads,[undefined],'the signed download URL must not receive the API token');
  await assert.rejects(async()=>readText(await source.attachment(sourceProject,{id:ship.gid,key:key(ship.gid)},file.gid,5)),
    error=>error instanceof SourceFailure && error.reason==='unavailable');
  await assert.rejects(async()=>readText(await source.attachment(sourceProject,issue,file.gid,4)),
    error=>error instanceof SourceFailure && error.reason==='invalid-response');
  assert.deepEqual((await source.people(sourceProject,null)).items,[person(oleg),person(mira)]);
  state.failure={status:402};
  assert.deepEqual(await source.details(sourceProject,issue,'worklog',null,context),{items:[],next:null});
});

test(docs+'rate-limits and '+docs+'errors map Retry-After, revoked tokens and missing access',async t=>{
  const {source,state}=await connectSource(t);
  const context={projectKey:sourceProject.key};
  const start={watermark:null,page:null};
  for (const [status,reason,retryAfter] of [[429,'retry','17'],[503,'retry',undefined],[401,'authorization',undefined],[403,'unavailable',undefined],
    [404,'unavailable',undefined]] as const) {
    state.failure={status,...retryAfter&&{retryAfter}};
    await assert.rejects(source.issues(sourceProject,start,context),error=>error instanceof SourceFailure && error.reason===reason &&
      (status!==429 || error.retryAfterMs===17_000));
  }
  state.failure=null;
  assert.equal((await source.issues(sourceProject,start,context)).items.length,4);
  await assert.rejects(connectAsanaProjectSource({} as PeerSyncStore,{provider:'asana'} as SyncSite,undefined,new AbortController().signal),
    error=>error instanceof SourceFailure && error.reason==='authorization');
});

async function transfer(t:TestContext) {
  withWebhookEnv(t);
  const fixture=await asanaProjectFixture(t);
  const connect=ProjectSourceRegistry.prototype.connect;
  t.mock.method(ProjectSourceRegistry.prototype,'connect',function(this:ProjectSourceRegistry,site:SyncSite,config:Config,
    credential:StoredCredential|undefined,signal:AbortSignal) {
    return connect.call(this,{...site,baseUrl:fixture.base},config,credential,signal);
  });
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  await response(await f.request(f.admin,sites,'POST',{provider:'asana',name:'Asana',baseUrl:'https://evil.example'}),400);
  const site=await response<{id:string;baseUrl:string}>(await f.request(f.admin,sites,'POST',
    {provider:'asana',name:'Asana',baseUrl:'https://app.asana.com'}),201);
  const path=sites+'/'+site.id;
  const settings={version:0,enabled:false,actorId:null,syncComments:true,syncAttachments:true,syncWorklogs:true,statuses:[],
    credential:{kind:'token',token:'fixture-token'}};
  await response(await f.request(f.admin,path+'/sync','PUT',settings),200);
  const action=path+'/project-sync',selection={remoteProject:project.gid};
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,action+'/preview','POST',selection),200);
  assert.equal(preview.createClassifications,true);
  const mapping:ProjectSyncMapping={statuses:{},types:{},priorities:{},people:{}};
  for (const value of preview.options.priorities) {
    const match=value.suggested??preview.targets.priorities.find(entry=>entry.name.toLowerCase()===value.name.toLowerCase())?.id??
      preview.targets.priorities[0]?.id;
    if (match) mapping.priorities[value.id]=match;
  }
  await response(await f.request(f.admin,action+'/start','POST',{...selection,confirmUnrestricted:true,mapping}),200);
  const status=async()=>(await response<ProjectSyncStatus>(await f.request(f.admin,action+'/status?remoteProject='+project.gid),200)).pass;
  const pass=async()=>(await f.db.pool.query<{site_id:string;state:string;last_problem:string|null;remaining:number}>(`SELECT site_id,state,last_problem,
    extract(epoch FROM ready_at-clock_timestamp())::float8 AS remaining FROM peer_project_passes WHERE source_site_id=$1`,[site.id])).rows[0];
  const settled=()=>until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{site_id:string}>(`SELECT p.site_id FROM peer_project_passes p WHERE p.source_site_id=$1
      AND p.phase='changes' AND p.state='running' AND p.lease IS NULL AND p.ready_at>clock_timestamp()+interval '10 seconds'
      AND NOT EXISTS(SELECT FROM peer_project_detail_pages d WHERE d.site_id=p.site_id)`,[site.id]);
    return row;
  },'the Asana project must finish its transfer',30_000);
  const wake=()=>f.db.pool.query('UPDATE peer_project_passes SET ready_at=statement_timestamp() WHERE source_site_id=$1',[site.id]);
  await settled();
  const projectId=(await status())!.projectId;
  return {...f,...fixture,site,path,preview,projectId,pass,settled,wake,settings};
}

test(docs+'get-tasks-for-project transfers an Asana project with subtasks, comments, files, time and people',async t=>{
  const f=await transfer(t);
  assert.equal(f.site.baseUrl,'https://app.asana.com');
  assert.deepEqual(f.preview.project,sourceProject);
  assert.deepEqual(f.preview.options.people.map(user=>user.name).sort(),['Mira Stone','Oleg Petrov']);
  assert.deepEqual(f.preview.options.statuses.map(status=>status.name).sort(),['Backlog','Done','In progress','To Do']);
  const {rows:issues}=await f.db.pool.query<{title:string;level:string;parent:string|null;status:string;category:string;labels:string[]}>(`
    SELECT i.title,c.level,p.title AS parent,s.name AS status,s.category,i.labels FROM issues i JOIN issue_types t ON t.id=i.type_id
    JOIN issue_type_catalogue c ON c.id=t.catalogue_id JOIN issue_statuses s ON s.id=i.status_id LEFT JOIN issues p ON p.id=i.parent_id
    WHERE i.project_id=$1 ORDER BY i.title`,[f.projectId]);
  assert.deepEqual(issues.map(({status:_status,...row})=>row),[
    {title:'Buy tape',level:'subtask',parent:'Count winter stock',category:'done',labels:[]},
    {title:'Count winter stock',level:'standard',parent:null,category:'todo',labels:['stock']},
    {title:'Label boxes',level:'subtask',parent:'Count winter stock',category:'todo',labels:[]},
    {title:'Ship pallets',level:'standard',parent:null,category:'done',labels:[]},
  ]);
  assert.equal(issues[1]!.status,'Backlog','an Asana section becomes a status');
  const details=await f.db.pool.query<{comments:number;seconds:number;files:string[]}>(`SELECT
    (SELECT count(*)::int FROM issue_comments c WHERE c.issue_id=i.id AND c.body_doc::text LIKE '%42%') AS comments,
    (SELECT sum(seconds)::int FROM worklog_entries w WHERE w.issue_id=i.id) AS seconds,
    (SELECT array_agg(a.name) FROM issue_attachments a WHERE a.issue_id=i.id) AS files
    FROM issues i WHERE i.project_id=$1 AND i.title='Count winter stock'`,[f.projectId]);
  assert.deepEqual(details.rows,[{comments:1,seconds:5400,files:['waybill.txt']}]);
  await until(async()=>{
    const {rows}=await f.db.pool.query<{source:string;target:string;kind:string}>(`SELECT a.title AS source,b.title AS target,l.kind FROM issue_links l
      JOIN issues a ON a.id=l.source_id AND a.project_id=$1 JOIN issues b ON b.id=l.target_id`,[f.projectId]);
    return rows.length===1 && rows[0]!.source==='Count winter stock' && rows[0]!.target==='Ship pallets' && rows[0]!.kind==='blocks' || undefined;
  },'the dependency must become a blocks link',15_000);
  const {rows:[stored]}=await f.db.pool.query<{id:string}>(`SELECT a.id FROM issue_attachments a JOIN issues i ON i.id=a.issue_id
    WHERE i.project_id=$1 AND a.name='waybill.txt'`,[f.projectId]);
  await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{description:string}>(`SELECT description_doc::text AS description FROM issues
      WHERE project_id=$1 AND title='Count winter stock'`,[f.projectId]);
    return row?.description.includes(stored!.id) || undefined;
  },'the embedded image must point at the imported file',15_000);
  const report=await f.db.pool.query("SELECT remote_id FROM peer_project_reports WHERE site_id=$1 AND reason='external-attachment'",[(await f.pass())!.site_id]);
  assert.equal(report.rowCount,1);
  assert.deepEqual(f.state.downloads,[undefined]);
  await response(await f.request(f.admin,f.path+'/sync','PUT',{...f.settings,version:1,enabled:true,credential:undefined}),400);
});

test(docs+'get-events keeps an imported Asana project up to date',async t=>{
  const f=await transfer(t);
  replaceTask(f.state,{...count,name:'Count winter stock twice',completed:true,completed_at:'2025-01-18T09:00:00.000Z'});
  await f.wake();
  await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{category:string}>(`SELECT s.category FROM issues i JOIN issue_statuses s ON s.id=i.status_id
      WHERE i.project_id=$1 AND i.title='Count winter stock twice'`,[f.projectId]);
    return row?.category==='done' || undefined;
  },'the changed Asana task must reach Taskcup',20_000);
});

test(docs+'rate-limits waits for Retry-After and stops on a revoked token',async t=>{
  const f=await transfer(t);
  f.state.failure={status:429,retryAfter:'40'};
  await f.wake();
  const limited=await until(async()=>{
    const row=await f.pass();
    return row?.last_problem==='retry'?row:undefined;
  },'a rate limit must postpone the transfer',20_000);
  assert.equal(limited.state,'running');
  assert.ok(limited.remaining>30 && limited.remaining<=40,'wait '+limited.remaining+' seconds');
  f.state.failure={status:401};
  await f.wake();
  await until(async()=>(await f.pass())?.state==='authorization' || undefined,'a revoked token must stop the transfer',20_000);
  f.state.failure={status:403};
  const preview=await f.request(f.admin,f.path+'/project-sync/preview','POST',{remoteProject:project.gid});
  assert.notEqual(preview.status,200);
});

// https://developers.asana.com/reference/getevents: "Sync tokens always expire after 24 hours". A snapshot of a large project
// can take longer under rate limits; the tasks changed since it started are read again instead of rescanning the project.
test(docs+'get-events catches up through modified_since when the sync token expired after a long snapshot',async t=>{
  const {source,state}=await connectSource(t);
  const context={projectKey:sourceProject.key};
  const snapshot=await source.issues(sourceProject,{watermark:null,page:null},context);
  state.issued.clear();
  replaceTask(state,{...ship,name:'Ship pallets on Monday',modified_at:new Date().toISOString()});
  const seen:SourceIssue[]=[];
  let cursor={watermark:snapshot.watermark,page:null as string|null};
  for (let call=0;call<10;call++) {
    const page=await source.changes(sourceProject,cursor,context);
    seen.push(...page.items);
    cursor={watermark:page.watermark,page:page.next};
    if (page.next===null) break;
  }
  assert.equal(cursor.page,null);
  assert.deepEqual(seen.map(item=>[item.id,available(item).title]),[[ship.gid,'Ship pallets on Monday']]);
  const modified=state.requests.filter(request=>request.path==='/tasks' && request.query.has('modified_since'));
  assert.equal(modified.length,1);
  assert.ok(Date.parse(modified[0]!.query.get('modified_since')!)<=Date.now()-10*60*1000,'the window overlaps the snapshot start');
  replaceTask(state,{...ship,name:'Ship pallets on Tuesday'});
  const next=await source.changes(sourceProject,cursor,context);
  assert.deepEqual(next.items.map(item=>available(item).title),['Ship pallets on Tuesday'],'events resume with the new token');
});

// A subtask that is not itself in the project is imported under its root. When the root leaves the project, Asana reports the
// root only, so its subtasks leave with it.
test(docs+'get-events marks the subtasks of a task removed from the project unavailable',async t=>{
  const {source,state}=await connectSource(t);
  const context={projectKey:sourceProject.key};
  const snapshot=await source.issues(sourceProject,{watermark:null,page:null},context);
  const elsewhere=count.memberships.filter(entry=>entry.project.gid!==project.gid);
  state.tasks=state.tasks.map(row=>row.gid===count.gid?{...count,memberships:elsewhere}:row);
  state.log.push({user:{gid:mira.gid,resource_type:'user',name:mira.name},created_at:'2025-01-18T09:00:00.000Z',type:'task',action:'removed',
    resource:{gid:count.gid,resource_type:'task',name:count.name},parent:{gid:project.gid,resource_type:'project',name:project.name}});
  const delta=await source.changes(sourceProject,{watermark:snapshot.watermark,page:null},context);
  assert.deepEqual(delta.items.map(item=>[item.id,item.availability]),
    [[count.gid,'unavailable'],[label.gid,'unavailable'],[tape.gid,'unavailable']]);
});
