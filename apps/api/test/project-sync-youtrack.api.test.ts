import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {test,type TestContext} from 'node:test';
import {documentReferences,type ProjectSyncPreview,type ProjectSyncReportPage,type ProjectSyncStatus,type RichDocument} from '@taskcup/shared';
import {connectYouTrackProjectSource} from '../src/modules/peer-sync/providers/youtrack-project';
import type {SourceIssue} from '../src/modules/peer-sync/project-source';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {issueFixture,response} from './issues-fixture';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {attachment,comment,day,people,project,restrictedTo,served,sprint,states,types,workItem,youtrackFixture,youtrackIssue,
  type YouTrackSource} from './fixtures/project-source-youtrack';

const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII=','base64');
const secret=Buffer.from('secret');

function warehouse():YouTrackSource {
  const epic=youtrackIssue(1,{summary:'Переезд склада',fields:{state:states.progress,type:types.epic}});
  const bug=youtrackIssue(3,{summary:'Весы врут',resolved:day(5),fields:{state:states.fixed,type:types.bug}});
  const task=youtrackIssue(2,{requiredFor:[bug],summary:'Пересчитать запас',description:'Сверить **остатки** по накладной\n\n![](waybill.png){width=70%}',
    parent:epic,tags:['stock','инвентаризация'],commentsCount:2,
    fields:{state:states.progress,type:types.task,assignee:people.oleg,estimate:90,dock:'Ворота 4',notes:'Только *ночью*',due:day(20)}});
  const hidden=youtrackIssue(4,{summary:'Закрытая проверка',visibility:restrictedTo});
  const note=comment('4-11','Пересчитал, расхождений нет',day(3)),audit=comment('4-12','Аудит',day(3),restrictedTo);
  const files=[attachment('74-1','waybill.png',image,day(2),{mimeType:'image/png'}),
    attachment('74-2','audit.txt',secret,day(3),{comment:audit})];
  task.attachments=files;
  return {issues:[epic,task,bug,hidden],
    comments:new Map([[task.id,[note,audit]]]),
    workItems:new Map([[task.id,[workItem('140-1',90,day(4),'Пересчёт полок','Инвентаризация')]]]),
    attachments:new Map([[task.id,files]]),files:new Map([['74-1',image],['74-2',secret]]),
    sprintIssues:[task.id],status:200,calls:[]};
}

async function youtrackTransfer(t:TestContext,source:YouTrackSource) {
  withWebhookEnv(t);
  const base=await youtrackFixture(t,source);
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const sites='/projects/'+f.main.id+'/peer-sites';
  const site=await response<{id:string;provider:string}>(await f.request(f.admin,sites,'POST',{provider:'youtrack',name:'Склад YouTrack',baseUrl:'https://youtrack.example/youtrack'}),201);
  assert.equal(site.provider,'youtrack');
  // Site addresses are HTTPS-only; the fixture listens on a local HTTP port.
  await f.db.pool.query('UPDATE peer_sites SET base_url=$2 WHERE id=$1',[site.id,base]);
  const path=sites+'/'+site.id,action=path+'/project-sync';
  const settings={enabled:false,version:0,syncComments:false,syncAttachments:false,statuses:[],actorId:null};
  await response(await f.request(f.admin,path+'/sync','PUT',{...settings,credential:{kind:'token',token:'perm:warehouse.reader'}}),200);
  const readPass=async()=>(await f.db.pool.query<{site_id:string;project_id:string;lease:string|null;remaining:number;phase:string;state:string;
    last_problem:string|null;checkpoint:{page:string|null;watermark:string|null}}>(`SELECT p.*,s.project_id,
    extract(epoch from p.ready_at-clock_timestamp())::float8 AS remaining FROM peer_project_passes p JOIN peer_sites s ON s.id=p.site_id
    WHERE p.source_site_id=$1 AND p.remote_project=$2`,[site.id,project.id])).rows[0];
  const idle=async()=>until(async()=>{
    const row=await readPass();
    if (row?.state==='failed') assert.fail('pass failed '+row.last_problem);
    return row?.phase==='changes' && !row.lease && row.remaining>10?row:undefined;
  },'pass did not drain',25_000);
  const deltas=()=>source.calls.filter(c=>c.path==='/api/issues' && c.query.get('query')?.endsWith('updated desc')).length;
  const cycle=async()=>{
    await idle();
    const before=deltas();
    await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE source_site_id=$1',[site.id]);
    await until(()=>deltas()>before||undefined,'delta did not run');
    return idle();
  };
  const preview=async()=>response<ProjectSyncPreview>(await f.request(f.admin,action+'/preview','POST',{remoteProject:project.id}),200);
  const start=async()=>f.request(f.admin,action+'/start','POST',{remoteProject:project.id,mapping:{statuses:{},types:{},priorities:{},people:{}}});
  return {...f,site,action,readPass,idle,cycle,preview,start};
}

const issueRows=async(f:Awaited<ReturnType<typeof youtrackTransfer>>,projectId:string)=>(await f.db.pool.query<{
  id:string;number:number;title:string;labels:string[];parent:number|null;status:string;category:string;type:string}>(`
  SELECT i.id,i.number,i.title,i.labels,parent.number AS parent,s.name AS status,s.category,t.name AS type FROM issues i
  JOIN issue_statuses s ON s.id=i.status_id JOIN issue_types t ON t.id=i.type_id LEFT JOIN issues parent ON parent.id=i.parent_id
  WHERE i.project_id=$1 ORDER BY i.number`,[projectId])).rows;

test('YouTrack: a project transfers with hierarchy, links, tags, states, comments, work items, files and sprints',async t=>{
  const source=warehouse();
  const f=await youtrackTransfer(t,source);
  const preview=await f.preview();
  assert.deepEqual(preview.project,{id:project.id,key:'WH',name:project.name});
  assert.equal(preview.counts.issues,3);
  assert.equal(preview.counts.comments,1);
  assert.equal(preview.counts.worklogs,1);
  assert.equal(preview.counts.attachments,1);
  assert.equal(preview.counts.sprints,1);
  assert.ok(preview.problems.some(p=>p.reason==='restricted'));
  assert.ok(preview.problems.some(p=>p.reason==='restricted-comment'));
  assert.deepEqual(preview.options.statuses.map(s=>s.name).sort(),['Fixed','In Progress','Open']);
  assert.deepEqual(preview.options.people.map(p=>p.id).sort(),[people.jane.id,people.oleg.id]);
  assert.ok(source.calls.every(call=>call.path.startsWith('/api/')));
  assert.ok(source.calls.filter(call=>call.path!=='/api/files/74-1').every(call=>call.authorization==='Bearer perm:warehouse.reader'));

  const started=await response<ProjectSyncStatus>(await f.start(),200);
  const projectId=started.pass!.projectId;
  await f.idle();
  const rows=await issueRows(f,projectId);
  assert.deepEqual(rows.map(r=>[r.number,r.title,r.parent,r.type]),[[1,'Переезд склада',null,'Эпик'],[2,'Пересчитать запас',1,'Задача'],[3,'Весы врут',null,'Баг']]);
  assert.deepEqual(rows.map(r=>[r.status,r.category]),[['В работе','in_progress'],['В работе','in_progress'],['Fixed','done']]);
  assert.deepEqual(rows[1]!.labels.sort(),['stock','инвентаризация']);
  const [task,bug]=[rows[1]!.id,rows[2]!.id];
  const {rows:links}=await f.db.pool.query('SELECT kind FROM issue_links WHERE source_id=$1 AND target_id=$2',[task,bug]);
  assert.deepEqual(links,[{kind:'blocks'}]);
  const {rows:comments}=await f.db.pool.query<{body:string}>('SELECT body FROM issue_comments WHERE issue_id=$1',[task]);
  assert.deepEqual(comments.map(c=>c.body),['Пересчитал, расхождений нет']);
  const {rows:work}=await f.db.pool.query('SELECT seconds,comment FROM worklog_entries WHERE issue_id=$1',[task]);
  assert.deepEqual(work,[{seconds:5400,comment:'Инвентаризация\nПересчёт полок'}]);
  const {rows:files}=await f.db.pool.query<{id:string;name:string;size:number}>('SELECT id,name,size FROM issue_attachments WHERE issue_id=$1',[task]);
  assert.deepEqual(files.map(({name,size})=>({name,size})),[{name:'waybill.png',size:image.length}]);
  assert.ok(!source.calls.some(call=>call.path==='/api/files/74-2'),'a file on a restricted comment must not be downloaded');
  const {rows:[local]}=await f.db.pool.query<{key:string}>(`SELECT p.key||'-'||i.number AS key FROM issues i
    JOIN projects p ON p.id=i.project_id WHERE i.id=$1`,[task]);
  const card=await until(async()=>{
    const value=await response<{descriptionDocument:RichDocument;description:string}>(await f.request(f.admin,'/issues/'+local!.key),200);
    return documentReferences(value.descriptionDocument).mediaIds.length?value:undefined;
  },'the embedded file was not linked after download',15_000);
  assert.deepEqual(documentReferences(card.descriptionDocument).mediaIds,[files[0]!.id]);
  assert.ok(card.description.includes('остатки'));
  const {rows:sprints}=await f.db.pool.query<{name:string}>(`SELECT s.name FROM board_sprints s JOIN issues i ON i.board_sprint_id=s.id
    WHERE i.id=$1`,[task]);
  assert.deepEqual(sprints.map(s=>s.name),[sprint.name]);
});

test('YouTrack: later runs bring edits and new issues from the update order',async t=>{
  const source=warehouse();
  const f=await youtrackTransfer(t,source);
  const started=await response<ProjectSyncStatus>(await f.start(),200);
  const projectId=started.pass!.projectId;
  await f.idle();
  const now=Date.parse(served);
  const bug=source.issues[2]!;
  bug.summary='Весы откалиброваны';
  bug.updated=now;
  source.issues.push(youtrackIssue(5,{summary:'Новая поставка',created:now,updated:now}));
  const pass=await f.cycle();
  assert.equal(pass.phase,'changes');
  const rows=await until(async()=>{
    const current=await issueRows(f,projectId);
    return current.length===4 && current[2]!.title===bug.summary?current:undefined;
  },'changes were not applied',15_000);
  assert.deepEqual(rows.map(r=>[r.number,r.title]),[[1,'Переезд склада'],[2,'Пересчитать запас'],[3,'Весы откалиброваны'],[5,'Новая поставка']]);
  const delta=source.calls.filter(c=>c.path==='/api/issues' && c.query.get('query')?.endsWith('updated desc')).at(-1)!;
  assert.equal(delta.query.get('$skip'),'0');
});

test('YouTrack: 429 keeps the checkpoint and waits for Retry-After',async t=>{
  const source=warehouse();
  const f=await youtrackTransfer(t,source);
  await response<ProjectSyncStatus>(await f.start(),200);
  const settled=await f.idle();
  source.status=429;
  source.retryAfter='60';
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE source_site_id=$1',[f.site.id]);
  const waiting=await until(async()=>{
    const row=await f.readPass();
    return row?.last_problem==='retry' && !row.lease?row:undefined;
  },'the rate limit was not recorded',15_000);
  assert.ok(waiting.remaining>45,'Retry-After must delay the next attempt: '+waiting.remaining);
  assert.equal(waiting.state,'running');
  assert.deepEqual(waiting.checkpoint,settled.checkpoint);
  source.status=200;
  source.retryAfter=undefined;
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE source_site_id=$1',[f.site.id]);
  await f.idle();
});

test('YouTrack: a rejected token asks to reconnect, a forbidden project asks to check the access, a lost token stops the transfer',async t=>{
  const source=warehouse();
  const f=await youtrackTransfer(t,source);
  source.status=401;
  const denied=await f.request(f.admin,f.action+'/preview','POST',{remoteProject:project.id});
  assert.equal(denied.status,409);
  assert.equal((await denied.json() as {error:{code:string}}).error.code,'PROJECT_SOURCE_AUTHORIZATION');
  source.status=403;
  const forbidden=await f.request(f.admin,f.action+'/preview','POST',{remoteProject:project.id});
  assert.equal(forbidden.status,409,'waiting does not open the project');
  assert.equal((await forbidden.json() as {error:{code:string}}).error.code,'PROJECT_SOURCE_NOT_FOUND');
  source.status=200;
  await response<ProjectSyncStatus>(await f.start(),200);
  await f.idle();
  source.status=401;
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp() WHERE source_site_id=$1',[f.site.id]);
  const stopped=await until(async()=>{
    const row=await f.readPass();
    return row?.state==='authorization' && !row.lease?row:undefined;
  },'the transfer did not stop for authorization',15_000);
  assert.equal(stopped.last_problem,'authorization');
});

test('YouTrack: sites accept project transfers only',async t=>{
  const source=warehouse();
  const f=await youtrackTransfer(t,source);
  const sync='/projects/'+f.main.id+'/peer-sites/'+f.site.id+'/sync';
  const enable=await f.request(f.admin,sync,'PUT',{enabled:true,version:1,syncComments:false,syncAttachments:false,statuses:[],actorId:null});
  assert.equal(enable.status,400);
  const oauth=await f.request(f.admin,sync,'PUT',{enabled:false,version:1,syncComments:false,syncAttachments:false,statuses:[],actorId:null,
    credential:{kind:'jira-oauth',clientId:'warehouse',clientSecret:'secret-value'}});
  assert.equal(oauth.status,400);
  const available=await response<{items:{id:string}[]}>(await f.request(f.admin,'/projects/'+f.main.id+'/peer-sites/available'),200);
  assert.ok(!available.items.some(site=>site.id===f.site.id));
});

const many=<T>(count:number,row:(n:number)=>T)=>Array.from({length:count},(_,index)=>row(index+1));
const sourceProject={id:project.id,key:'WH',name:project.name};
const first={page:null,watermark:null};

async function directSource(t:TestContext,source:YouTrackSource) {
  withWebhookEnv(t);
  const base=await youtrackFixture(t,source);
  const local=await issueFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,provider:'youtrack',baseUrl:base,version:1,available:true,oauthPeerId:null};
  return connectYouTrackProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token:'perm:warehouse.reader'},new AbortController().signal);
}

function shown(issue:SourceIssue|undefined) {
  if (issue?.availability!=='available') throw Error('expected an available issue');
  return issue;
}

const plain=(rows:YouTrackSource['issues'])=>({issues:rows,comments:new Map(),workItems:new Map(),attachments:new Map(),files:new Map(),
  sprintIssues:[],status:200,calls:[]} as YouTrackSource);

test('https://www.jetbrains.com/help/youtrack/devportal/api-concept-pagination.html: an issue removed while paging does not shift another one out',async t=>{
  const rows=Array.from({length:60},(_,index)=>youtrackIssue(index+1));
  const source=plain(rows);
  const issues=await directSource(t,source);
  const page=await issues.issues(sourceProject,first,{projectKey:'WH'});
  assert.equal(page.items.length,50);
  source.issues.splice(0,1);
  const rest=await issues.issues(sourceProject,{page:page.next,watermark:null},{projectKey:'WH'});
  assert.deepEqual(rest.items.map(issue=>issue.key),Array.from({length:10},(_,index)=>'WH-'+String(index+51)),'snapshot order');
  const now=Date.parse(served);
  for (const [index,row] of source.issues.entries()) row.updated=now-index*1000;
  const watermark=String(now-60_000);
  const delta=await issues.changes(sourceProject,{page:null,watermark},{projectKey:'WH'});
  assert.equal(delta.items.length,50);
  source.issues.splice(0,1);
  const older=await issues.changes(sourceProject,{page:delta.next,watermark},{projectKey:'WH'});
  assert.deepEqual(older.items.map(issue=>issue.key),Array.from({length:9},(_,index)=>'WH-'+String(index+52)),'update order');
});

test('https://www.jetbrains.com/help/youtrack/devportal/api-entity-Issue.html: an issue with two parents from old data keeps the first one',async t=>{
  const epic=youtrackIssue(1,{fields:{state:states.open,type:types.epic}}),other=youtrackIssue(2,{fields:{state:states.open,type:types.epic}});
  const task=youtrackIssue(3,{parent:epic});
  task.parent.issues.push({id:other.id,idReadable:other.idReadable,$type:'Issue'});
  const issues=await directSource(t,plain([epic,other,task]));
  const read=shown(await issues.readIssue!(sourceProject,{id:task.id,key:'WH-3'},{projectKey:'WH'}));
  assert.deepEqual(read.parent,{id:epic.id,key:'WH-1'});
});

test('https://www.jetbrains.com/help/youtrack/devportal/api-entity-ProjectCustomField.html: private fields and limited comments name no one',async t=>{
  const source=warehouse();
  const task=source.issues[1]!;
  const reviewer={id:'58-11',name:'Security reviewer',fieldType:{id:'user[1]',$type:'FieldType'},$type:'CustomField'};
  task.customFields.push({id:'95-1',name:reviewer.name,value:{...people.jane,id:'1-9',login:'sec',fullName:'Секретный Ревьюер',email:'sec@example.test'},
    projectCustomField:{id:'95-1',isPublic:false,field:reviewer,$type:'UserProjectCustomField'},$type:'SingleUserIssueCustomField'} as never);
  const issues=await directSource(t,source);
  const read=shown(await issues.readIssue!(sourceProject,{id:task.id,key:'WH-2'},{projectKey:'WH'}));
  assert.deepEqual(read.participants?.map(person=>person.id).sort(),[people.jane.id,people.oleg.id],'a private field is not a participant');
  const comments=await issues.details(sourceProject,{id:task.id,key:'WH-2'},'comment',null,{projectKey:'WH'});
  const limited=comments.items.find(item=>item.id==='4-12')!;
  assert.deepEqual([limited.restricted,limited.author],[true,null],'a limited comment keeps its author private');
});

test('https://www.jetbrains.com/help/youtrack/devportal/api-entity-IssueWorkItem.html: logged time names its work item type above its text',async t=>{
  const source=warehouse(),task=source.issues[1]!;
  const long='я'.repeat(19_999);
  source.workItems.set(task.id,[workItem('140-1',90,day(4),'Сверил **полки**','Инвентаризация'),workItem('140-2',15,day(4),null,'Testing'),
    workItem('140-3',30,day(5),'Без типа'),workItem('140-4',30,day(5),null),workItem('140-5',30,day(5),long,'Development')]);
  const issues=await directSource(t,source);
  const page=await issues.details(sourceProject,{id:task.id,key:'WH-2'},'worklog',null,{projectKey:'WH'});
  const bodies=page.items.map(item=>item.kind==='worklog'?item.body:assert.fail());
  assert.deepEqual(bodies.slice(0,4).map(body=>body.text),['Инвентаризация\nСверил полки','Testing','Без типа','']);
  assert.deepEqual(bodies[0]!.document?.content[0],{type:'paragraph',content:[{type:'text',text:'Инвентаризация',marks:[{type:'strong'}]}]});
  assert.deepEqual([bodies[4]!.text,bodies[4]!.warnings],[long,['document-limit']],'a comment without room for the type is kept whole and reported');
});

// The release before did not note in the checkpoint that a transfer keeps its details up. The migration and the worker do the rest.
const recovery=resolve(__dirname,'../migrations/peer-sync/4601_peer_sync_detail_recovery.sql');
test('YouTrack: after the upgrade the time of an unchanged issue gets its work item type, and an edit made in Taskcup stays',
  async t=>{
    const source=warehouse(),task=source.issues[1]!;
    source.workItems.set(task.id,[workItem('140-1',90,day(4),'Пересчёт'),workItem('140-2',30,day(4),'Сверка')]);
    const f=await youtrackTransfer(t,source),db=f.db.pool;
    await response(await f.start(),200);
    const {site_id:site}=await f.idle();
    const logged=async()=>(await db.query<{id:string;comment:string}>(`SELECT w.id,w.comment FROM peer_sync_bindings b JOIN peer_sync_items r ON r.binding_id=b.id
      JOIN worklog_entries w ON w.id=r.local_id WHERE b.site_id=$1 AND r.kind='worklog' ORDER BY r.remote_id`,[site])).rows;
    const before=await logged();
    assert.deepEqual(before.map(row=>row.comment),['Пересчёт','Сверка']);
    await db.query("UPDATE worklog_entries SET comment='Исправлено в Taskcup',updated_at=clock_timestamp() WHERE id=$1",[before[1]!.id]);
    source.workItems.set(task.id,[workItem('140-1',90,day(4),'Пересчёт','Инвентаризация'),workItem('140-2',30,day(4),'Сверка','Testing')]);
    await db.query(await readFile(recovery,'utf8')+"UPDATE peer_project_passes SET checkpoint=checkpoint-'details',ready_at=clock_timestamp();");
    const after=await until(async()=>{
      const rows=await logged();
      return rows[0]!.comment==='Пересчёт'?undefined:rows;
    },'the upgrade must bring the type of the logged time',60_000);
    assert.deepEqual(after,[{id:before[0]!.id,comment:'Инвентаризация\nПересчёт'},{id:before[1]!.id,comment:'Исправлено в Taskcup'}]);
  });

test('YouTrack: the report names a field whose values may continue past one answer',async t=>{
  const source=warehouse();
  source.issues[2]=youtrackIssue(3,{fields:{state:states.open,type:types.bug,fix:Array.from({length:60},(_,n)=>({id:'133-'+(100+n),name:'2026.'+n,$type:'VersionBundleElement'}))}});
  const f=await youtrackTransfer(t,source);
  assert.ok((await f.preview()).problems.some(problem=>problem.reason==='unmapped'));
  await response(await f.start(),200);
  await f.idle();
  const {rows}=await f.db.pool.query<{codes:string[]}>(`SELECT r.warning_codes AS codes FROM peer_project_reports r JOIN peer_project_passes p ON p.site_id=r.site_id
    WHERE p.source_site_id=$1 AND r.remote_id=$2 AND r.reason='unmapped'`,[f.site.id,source.issues[2]!.id]);
  assert.deepEqual(rows,[{codes:['field:58-5:incomplete']}]);
});

const builtInFields=['State','Type','Priority','Assignee','Due Date','Fix versions','Affected versions','Subsystem'];
// Names and dates that only a reader of private fields may know.
const privateValues=/In Progress|Fixed|Epic|Bug|Major|Секретный Исполнитель|investigator|2025-01-20|2025\.1|Stock|(?<![\w-])(?:69-2|67-10|67-2|133-19|95-1)(?![\w-])/u;

function privateWarehouse() {
  const investigator={...people.oleg,id:'1-9',login:'investigator',fullName:'Секретный Исполнитель'};
  const release={id:'133-19',name:'2025.1',$type:'VersionBundleElement'};
  const epic=youtrackIssue(1,{summary:'Проверка поставщика',fields:{state:states.progress,type:types.epic}});
  const task=youtrackIssue(2,{summary:'Сверить счета',parent:epic,resolved:day(6),
    fields:{state:states.fixed,type:types.bug,assignee:investigator,due:day(20),fix:[release]}});
  const affected={id:'58-12',name:'Affected versions',fieldType:{id:'version[*]',$type:'FieldType'},$type:'CustomField'};
  task.customFields.push({id:'92-12',name:affected.name,value:[release],
    projectCustomField:{id:'92-12',field:affected,$type:'VersionProjectCustomField'},$type:'MultiVersionIssueCustomField'} as never);
  return {...plain([epic,task]),privateFields:new Set(builtInFields)};
}

test('https://www.jetbrains.com/help/youtrack/devportal/api-entity-ProjectCustomField.html: private built-in fields stay in YouTrack',async t=>{
  const source=privateWarehouse();
  const issues=await directSource(t,source);
  const environment=await issues.environment!(sourceProject);
  assert.doesNotMatch(JSON.stringify(environment),privateValues,'a private field lists none of its values');
  const page=await issues.issues(sourceProject,first,{projectKey:'WH',environment});
  assert.doesNotMatch(JSON.stringify(page),privateValues);
  const task=shown(page.items[1]);
  assert.deepEqual([task.status.name,task.type.name,task.priority,task.assignee,task.dueDate],['Open','↳ Issue',null,null,null],
    'a private State does not show through the resolution either');
  assert.deepEqual([task.environment?.fixVersions,task.environment?.affectedVersions,task.environment?.components],[[],[],[]]);
  assert.deepEqual(task.privateValues,['status','type','priority','dueDate']);
  assert.ok(environment.statuses?.some(status=>status.id===task.status.id),'the neutral status can be mapped');
  assert.ok(environment.types?.some(type=>type.id===task.type.id),'the neutral type can be mapped');
  const people=await issues.people(sourceProject,null);
  assert.deepEqual(people.items.map(person=>person.id),['1-3']);
  source.privateFields!.clear();
  const open=shown(await issues.readIssue!(sourceProject,{id:task.id,key:task.key},{projectKey:'WH',environment:await issues.environment!(sourceProject)}));
  assert.deepEqual([open.status.name,open.type.name,open.priority?.name,open.assignee?.name,open.dueDate,open.privateValues],
    ['Fixed','Bug','Major','Секретный Исполнитель','2025-01-20',undefined]);
  assert.deepEqual(open.environment?.fixVersions,['133-19']);
});

test('YouTrack: private built-in fields reach no issue, history, preview or report',async t=>{
  const source=privateWarehouse();
  const f=await youtrackTransfer(t,source);
  const preview=await f.preview();
  assert.doesNotMatch(JSON.stringify({...preview,targets:undefined,fields:preview.fields?.map(field=>field.name)}),privateValues);
  assert.equal(preview.problems.find(problem=>problem.reason==='private-field')?.count,2);
  const started=await response<ProjectSyncStatus>(await f.start(),200);
  const projectId=started.pass!.projectId;
  await f.idle();
  const {rows}=await f.db.pool.query<{issue:string}>(`SELECT (to_jsonb(i)||jsonb_build_object('status',s.name,'type',t.name,'assignee',u.name,
      'history',(SELECT jsonb_agg(to_jsonb(h)) FROM issue_history h WHERE h.issue_id=i.id),
      'versions',(SELECT jsonb_agg(v.version_id) FROM release_issue_versions v WHERE v.issue_id=i.id),
      'components',(SELECT jsonb_agg(c.component_id) FROM issue_components c WHERE c.issue_id=i.id)))::text AS issue
    FROM issues i JOIN issue_statuses s ON s.id=i.status_id JOIN issue_types t ON t.id=i.type_id LEFT JOIN users u ON u.id=i.assignee_id
    WHERE i.project_id=$1 ORDER BY i.number`,[projectId]);
  assert.equal(rows.length,2);
  for (const {issue} of rows) {
    assert.doesNotMatch(issue,privateValues);
    const saved=JSON.parse(issue) as {due_date:string|null;versions:unknown;components:unknown};
    assert.deepEqual([saved.due_date,saved.versions,saved.components],[null,null,null]);
  }
  const {rows:versions}=await f.db.pool.query('SELECT row_to_json(v)::text AS stored FROM peer_project_issue_versions v');
  assert.doesNotMatch(JSON.stringify(versions),/Секретный Исполнитель|Major/u);
  const report=await response<ProjectSyncReportPage>(await f.request(f.admin,f.action+'/report?'+new URLSearchParams({remoteProject:project.id})),200);
  assert.doesNotMatch(JSON.stringify(report),privateValues);
  assert.deepEqual(report.items.map(item=>[item.issueKey,item.reason,item.warnings]),[
    ['WH-1','private-field',['status','type','priority','dueDate']],['WH-2','private-field',['status','type','priority','dueDate']]]);
});

test('YouTrack: the report says that tags were left out and which board could not be checked, without naming a tag',async t=>{
  const task=youtrackIssue(1,{tags:['stock']});
  task.tags.push({...task.tags[0]!,id:'6-9',name:'Watch this supplier',readSharingSettings:{permittedGroups:[],permittedUsers:[]}} as never);
  const others=many(42,n=>({id:'0-'+(100+n),shortName:'X'+n,name:'Project '+n,$type:'Project'}));
  const foreign=many(42,n=>({...youtrackIssue(n+10),project:{...project,id:'0-101'}}));
  const source={...plain([task,...foreign]),boards:[{id:'108-9',name:'Shared planning',projects:others,sprints:[{...sprint,issues:foreign.map(row=>row.id)}]}]};
  const f=await youtrackTransfer(t,source);
  const preview=await f.preview();
  assert.deepEqual(preview.problems.filter(row=>['private-field','unread-source'].includes(row.reason)).map(row=>row.reason).sort(),['private-field','unread-source']);
  const started=await response<ProjectSyncStatus>(await f.start(),200);
  await f.idle();
  const {rows}=await f.db.pool.query<{labels:string[]}>('SELECT labels FROM issues WHERE project_id=$1',[started.pass!.projectId]);
  assert.deepEqual(rows,[{labels:['stock']}]);
  const read=async()=>(await response<ProjectSyncReportPage>(await f.request(f.admin,f.action+'/report?'+new URLSearchParams({remoteProject:project.id})),200)).items
    .flatMap(({reason,warnings,values})=>['private-field','unread-source'].includes(reason)?[[reason,values??warnings]]:[]);
  assert.deepEqual(await read(),[['private-field',['labels']],['unread-source',['Shared planning']]]);
  const {rows:[leaks]}=await f.db.pool.query(`SELECT (SELECT count(*)::int FROM issues i WHERE to_jsonb(i)::text ~ 'supplier')
    +(SELECT count(*)::int FROM peer_project_issue_versions v WHERE to_jsonb(v)::text ~ 'supplier')+(SELECT count(*)::int FROM issue_history h WHERE to_jsonb(h)::text ~ 'supplier') AS count`);
  assert.equal(leaks.count,0);
  source.boards=[];
  await f.db.pool.query('UPDATE peer_project_passes SET ready_at=clock_timestamp(),next_snapshot_at=now() WHERE source_site_id=$1',[f.site.id]);
  await until(async()=>(await read()).length===1 || undefined,'the gap stays after it is gone',15_000);
});

test('https://www.jetbrains.com/help/youtrack/devportal/api-entity-Issue.html: text written in YouTrack Wiki is not read as Markdown',async t=>{
  const task=youtrackIssue(1,{description:'*Срочно* проверить\n# весы на рампе'});
  Object.assign(task,{usesMarkdown:false});
  const source=plain([task]);
  source.comments.set(task.id,[{...comment('4-21','# не заголовок',day(3)),usesMarkdown:false} as never]);
  const issues=await directSource(t,source);
  const read=shown(await issues.readIssue!(sourceProject,{id:task.id,key:'WH-1'},{projectKey:'WH'}));
  assert.equal(read.description.text,'*Срочно* проверить\n# весы на рампе');
  assert.ok(!JSON.stringify(read.description.document).includes('"heading"'),'the wiki line is not a Markdown heading');
  const comments=await issues.details(sourceProject,{id:task.id,key:'WH-1'},'comment',null,{projectKey:'WH'});
  const body=comments.items[0]!.kind==='comment'?comments.items[0]!.body:undefined;
  assert.equal(body?.text,'# не заголовок');
});

test('YouTrack: any issue type nests under any other one level below its parent',async t=>{
  const epic=youtrackIssue(1,{fields:{state:states.open,type:types.epic}});
  const story=youtrackIssue(2,{parent:epic});
  const task=youtrackIssue(3,{parent:story});
  const bug=youtrackIssue(4,{parent:task,fields:{state:states.open,type:types.bug}});
  const lone=youtrackIssue(5,{fields:{state:states.open,type:types.epic}});
  const inner=youtrackIssue(6,{parent:lone,fields:{state:states.open,type:types.epic}});
  const issues=await directSource(t,plain([epic,story,task,bug,lone,inner]));
  const environment=await issues.environment!(sourceProject);
  assert.deepEqual(environment.types?.map(type=>[type.name,type.level]),[['Epic','epic'],['↳ Epic','standard'],['↳↳ Epic','subtask'],
    ['Task','standard'],['↳ Task','subtask'],['Bug','standard'],['↳ Bug','subtask']]);
  const page=await issues.issues(sourceProject,first,{projectKey:'WH',environment});
  assert.deepEqual(page.items.map(shown).map(issue=>[issue.key,issue.type.name,issue.parent?.key??null]),[
    ['WH-1','Epic',null],['WH-2','Task','WH-1'],['WH-3','↳ Task','WH-2'],['WH-4','↳ Bug','WH-2'],['WH-5','Epic',null],['WH-6','↳ Epic','WH-5']]);
  const alone=shown(await issues.readIssue!(sourceProject,{id:bug.id,key:'WH-4'},{projectKey:'WH'}));
  assert.deepEqual([alone.type.name,alone.parent?.key],['↳ Bug','WH-2'],'a single read places the issue by its ancestors');
});

// Publishing a status waits for the administrator's workflow draft, so the neutral one has no place in the project yet.
test('YouTrack: the report of a private State does not claim a neutral status the issue did not get',async t=>{
  const {name}=states.open;
  Object.assign(states.open,{name:'Submitted'});
  t.after(()=>Object.assign(states.open,{name}));
  const source=privateWarehouse();
  source.privateFields=new Set();
  const f=await youtrackTransfer(t,source);
  const {projectId}=(await response<ProjectSyncStatus>(await f.start(),200)).pass!;
  await f.idle();
  const statuses=async()=>(await f.db.pool.query<{status:string}>(`SELECT s.name AS status FROM issues i JOIN issue_statuses s ON s.id=i.status_id
    WHERE i.project_id=$1 ORDER BY i.number`,[projectId])).rows.map(row=>row.status);
  const before=await statuses();
  assert.ok(!before.includes('Open'));
  await f.db.pool.query('UPDATE workflow_schemes SET draft=live WHERE project_id=$1',[projectId]);
  source.privateFields=new Set(['State','Priority']);
  await f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=clock_timestamp(),ready_at=clock_timestamp() WHERE source_site_id=$1',[f.site.id]);
  const reports=async()=>(await f.db.pool.query<{reason:string;codes:string[]|null}>(`SELECT r.reason,r.warning_codes AS codes FROM peer_project_reports r
    JOIN peer_project_passes p ON p.site_id=r.site_id WHERE p.source_site_id=$1 AND r.remote_id=$2 AND r.reason IN ('private-field','unmapped')
    ORDER BY r.reason`,[f.site.id,source.issues[0]!.id])).rows.map(({reason,codes})=>[reason,codes]);
  const reported=await until(async()=>{const rows=await reports();return rows.some(([,codes])=>codes?.length)?rows:undefined;},'the private State was not reported',20_000);
  assert.deepEqual(await statuses(),before,'the issue keeps the status it had');
  assert.deepEqual(reported,[['private-field',['priority']],['unmapped',['status:private-field']]]);
});
