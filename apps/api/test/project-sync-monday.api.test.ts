import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {text as readText} from 'node:stream/consumers';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncPreview} from '@taskcup/shared';
import {connectMondayProjectSource} from '../src/modules/peer-sync/providers/monday-project';
import {ApiError} from '../src/core';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {board,boardKey,choiceColumns,columns,ids,keys,lee,mondayFixture,multiLevelColumns} from './fixtures/project-source-monday';
import {assertSameRecords} from './fixtures/project-source-parity';
import {passFixture} from './fixtures/project-sync-pass';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {issueFixture,response} from './issues-fixture';

const docs='https://developer.monday.com/api-reference/docs/';
const project={id:board.id,key:boardKey,name:board.name};
const start={watermark:null,page:null},context={projectKey:boardKey};
const dana={id:'51001',name:'Dana Planner',email:'dana@example.test',active:true};
const writer={id:lee.id,name:lee.name,email:lee.email,active:false};
type Local=Awaited<ReturnType<typeof issueFixture>>;

function connect(local:Local,base:string,token='monday-fixture') {
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:base,provider:'monday',version:1,available:true,oauthPeerId:null};
  return connectMondayProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token},new AbortController().signal);
}

async function setup(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const fixture=await mondayFixture(t);
  return {...fixture,local,source:await connect(local,fixture.base)};
}

const failure=(reason:SourceFailure['reason'],retryAfterMs?:number)=>(error:unknown)=>
  error instanceof SourceFailure && error.reason===reason && (retryAfterMs===undefined || error.retryAfterMs===retryAfterMs);

test(docs+'boards and '+docs+'items-page read boards, items with subitems, statuses and people',async t=>{
  const {source,state}=await setup(t);
  assert.deepEqual(source.capabilities,{changes:'rescan',webhooks:false,writeBack:'source',writableFields:['title','description','dueDate'],
    issueParticipants:true,environment:['statuses','types','fields']});
  assert.deepEqual(await source.projects(null),{items:[project],next:null});
  const environment=await source.environment!(project);
  assert.deepEqual(environment.types?.map(type=>[type.id,type.level]),[['item','standard'],['subitem','subtask']]);
  assert.deepEqual(environment.statuses?.map(status=>[status.id,status.name,status.category]),[
    ['none','No status','todo'],['0','Working on it','in-progress'],['1','Done','done'],['2','Stuck','in-progress'],
    ['sub:none','No status','todo'],['sub:0','Working on it','in-progress'],['sub:1','Done','done']]);
  assert.deepEqual(environment.fields?.map(field=>[field.id,field.kind]),[
    ['other-assignees','people'],['__group__','single'],['text_mkx1','text'],['numbers','number']]);
  const first=await source.issues(project,start,{...context,environment});
  assert.deepEqual(first.items.map(row=>row.availability==='available'?[row.key,row.type.id,row.parent?.key??null,row.status.name]:row.id),[
    [keys.press,'item',null,'Working on it'],[keys.draft,'subitem',keys.press,'Done']]);
  const press=first.items[0]!;
  if (press.availability!=='available') throw Error('missing item');
  assert.equal(press.title,'Prepare press kit');
  assert.equal(press.description.text,'Collect logos and quotes');
  assert.deepEqual(press.assignee,dana);
  assert.deepEqual(press.environment?.otherAssignees,[writer],'a people column holds several owners');
  assert.deepEqual(press.priority,{id:'7',name:'High'});
  assert.deepEqual(press.labels,['launch','press']);
  assert.equal(press.dueDate,'2025-02-14');
  assert.deepEqual([press.comments,press.attachments,press.worklogs],[1,1,0]);
  assert.deepEqual(press.participants,[dana,writer]);
  assert.ok(first.next);
  assert.equal(first.watermark,null);
  const second=await source.issues(project,{watermark:null,page:first.next},{...context,environment});
  assert.deepEqual(second.items.map(row=>row.availability==='available'?[row.key,row.status.name,row.priority]:row.id),[[keys.venue,'Stuck',null]]);
  assert.equal(second.next,null);
  assert.deepEqual(state.operations.filter(name=>name==='TaskcupUsers'),['TaskcupUsers']);
  assert.deepEqual((await source.people(project,null)).items,[dana,writer]);
  const read=await source.readIssue!(project,{id:ids.draft,key:keys.draft},context);
  assert.equal(read.availability==='available' && read.parent?.id,ids.press);
});

test(docs+'updates and '+docs+'assets copy updates with replies and item files',async t=>{
  const {source,state}=await setup(t);
  const issue={id:ids.press,key:keys.press};
  const comments=await source.details(project,issue,'comment',null,context);
  assert.deepEqual(comments.items.map(row=>row.kind==='comment'?[row.id,row.author?.id,row.body.text.replace(/\s+/gu,' ')]:row.kind),[
    ['770001',lee.id,'Logo pack is ready • SVG • PNG'],['770002',dana.id,'Thanks!']]);
  assert.equal(comments.next,null);
  const files=await source.details(project,issue,'attachment',null,context);
  assert.deepEqual(files.items.map(row=>row.kind==='attachment'?[row.id,row.name,row.size,row.mediaType]:row.kind),[['880001','logo.png',5,'image/png']]);
  assert.deepEqual(await source.details(project,issue,'worklog',null,context),{items:[],next:null});
  assert.equal(await readText(await source.attachment(project,issue,'880001',5)),'press');
  assert.deepEqual(state.cdnAuthorization,[undefined]);
  await assert.rejects(source.attachment(project,issue,'880001',4),failure('invalid-response'));
  await assert.rejects(source.details(project,{id:'9129999999',key:boardKey+'-9129999999'},'comment',null,context),failure('unavailable'));
});

test(docs+'rate-limits turns a 429 with Retry-After and a complexity error into a timed retry',async t=>{
  const {source,state}=await setup(t);
  state.status=429;
  state.retryAfter='17';
  state.errors=[{message:'Rate Limit Exceeded',extensions:{code:'RATE_LIMIT_EXCEEDED',status_code:429}}];
  await assert.rejects(source.projects(null),failure('retry',17_000));
  state.status=200;
  state.retryAfter=undefined;
  state.errors=[{message:'Complexity budget exhausted',extensions:{code:'COMPLEXITY_BUDGET_EXHAUSTED',status_code:429,retry_in_seconds:12}}];
  await assert.rejects(source.projects(null),failure('retry',12_000));
});

test(docs+'authentication and '+docs+'errors report missing access, missing boards and expired cursors',async t=>{
  const {base,local,source,state}=await setup(t);
  const stranger=await connect(local,base,'revoked-token');
  await assert.rejects(stranger.projects(null),failure('authorization'));
  await assert.rejects(connectMondayProjectSource(local.app.get(PeerSyncStore),
    {id:randomUUID(),projectId:local.main.id,baseUrl:base,provider:'monday',version:1,available:true,oauthPeerId:null},
    {kind:'token',token:'monday-fixture',email:'dana@example.test'},new AbortController().signal),failure('authorization'));
  await assert.rejects(source.issues({...project,id:'4819999999'},start,context),failure('unavailable'));
  await assert.rejects(source.issues(project,{watermark:null,page:JSON.stringify({board:board.id,cursor:'stale'})},context),failure('invalid-cursor'));
  await assert.rejects(source.issues(project,{watermark:null,page:'not a checkpoint'},context),failure('invalid-cursor'));
  state.errors=[{message:'User unauthorized to perform action',extensions:{code:'USER_UNAUTHORIZED',status_code:403}}];
  await assert.rejects(source.projects(null),failure('authorization'));
});

const columnsGuide='https://developer.monday.com/api-reference/reference/columns';
const chosen={status:'color_stage',priority:'color_impact',assignee:'people_editor',dueDate:'date_live'};
const mappingRequired=(error:unknown)=>error instanceof ApiError &&
  (error.getResponse() as {error:{code:string}}).error.code==='PROJECT_MAPPING_REQUIRED';

test(columnsGuide+' lists the columns that can give the status, priority, assignee and due date and reads the chosen ones',async t=>{
  const {source,state}=await setup(t);
  state.columns=[...columns,...choiceColumns];
  const automatic=await source.environment!(project);
  assert.deepEqual(automatic.columns?.map(row=>[row.id,row.selected,row.automatic,row.options.map(option=>option.name)]),[
    ['status',null,'status',['Status','Priority','Stage','Impact']],['priority',null,'priority',['Status','Priority','Stage','Impact']],
    ['assignee',null,'person',['Owner','Editor']],['dueDate',null,'date4',['Due date','Go live']],
    ['sub:status',null,'sub:status',['Status']],['sub:priority',null,null,['Status']],['sub:assignee',null,'sub:person',['Owner']]]);
  const picked={...project,columns:chosen};
  const environment=await source.environment!(picked);
  assert.deepEqual(environment.columns?.slice(0,4).map(row=>row.selected),['color_stage','color_impact','people_editor','date_live']);
  assert.deepEqual(environment.statuses?.map(row=>row.id),['none','color_stage:0','color_stage:1','sub:none','sub:0','sub:1'],
    'label ids repeat between columns, so a chosen column names its own');
  const page=await source.issues(picked,start,{...context,environment});
  const press=page.items[0]!;
  assert.ok(press.availability==='available');
  assert.deepEqual([press.status,press.priority,press.assignee,press.dueDate],
    [{id:'color_stage:1',name:'Approved'},{id:'color_impact:7',name:'Major'},writer,'2025-03-03']);
  assert.ok(environment.fields?.some(field=>field.id==='status'),'a column that no longer gives the status is an ordinary field');
  assert.ok(Object.keys(chosen).every(role=>environment.fields?.some(field=>field.id===chosen[role as keyof typeof chosen])),
    'a chosen column stays a field, so values transferred from it earlier are kept');
  await source.writeBack!(picked,{id:ids.press,key:keys.press},{dueDate:'2025-03-10'});
  assert.deepEqual([state.pressLive,state.pressDue],['2025-03-10','2025-02-14'],'the due date returns to the column it came from');
  const subitems=await source.environment!({...project,columns:{'sub:priority':'sub:status'}});
  assert.equal(subitems.columns?.find(row=>row.id==='sub:priority')?.selected,'sub:status');
});

test(columnsGuide+' stops a transfer whose chosen column was deleted instead of reading another one',async t=>{
  const {source,state}=await setup(t);
  state.columns=[...columns,...choiceColumns.filter(column=>column.id!=='color_stage')];
  const picked={...project,columns:chosen},press={id:ids.press,key:keys.press};
  assert.equal((await source.environment!(picked)).columns?.[0]?.selected,null);
  await assert.rejects(source.issues(picked,start,context),mappingRequired);
  await assert.rejects(source.changes(picked,start,context),mappingRequired);
  await assert.rejects(source.readIssue!(picked,press,context),mappingRequired);
  await assert.rejects(source.writeBack!(picked,press,{title:'Не туда'}),mappingRequired);
  assert.deepEqual(state.writes,[]);
});

async function transfer(t:TestContext,prepare:(state:Awaited<ReturnType<typeof mondayFixture>>['state'])=>void=()=>{}) {
  withWebhookEnv(t);
  const fixture=await mondayFixture(t);
  prepare(fixture.state);
  const f=await passFixture(t,local=>connect(local,fixture.base),{provider:'monday',name:'Launch workspace',baseUrl:'https://company.monday.com',
    remoteProject:board.id,credential:{kind:'token',token:'monday-fixture'}});
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,f.path+'/preview','POST',f.selection),200);
  assert.deepEqual(preview.project,project);
  assert.equal(preview.createClassifications,true);
  assert.deepEqual(preview.options.people.map(person=>person.id).sort(),[dana.id,lee.id]);
  const high=preview.targets.priorities.find(row=>row.name.toLowerCase()==='high')??preview.targets.priorities[0]!;
  await response(await f.request(f.admin,f.path+'/start','POST',{...f.selection,confirmUnrestricted:true,mapping:{types:{},statuses:{},
    priorities:{'7':high.id},people:{[dana.id]:f.admin.id,[lee.id]:f.member.id}}}),200);
  await f.phase('changes');
  return {...f,monday:fixture.state,projectId:(await f.status())!.projectId};
}

test('a monday.com board moves to Taskcup with subitems, updates, files, people and statuses',async t=>{
  const f=await transfer(t);
  const issues=async()=>(await f.db.pool.query<{number:number;title:string;parent:number|null;status:string;assignee:string|null}>(`
    SELECT i.number,i.title,p.number AS parent,s.name AS status,i.assignee_id AS assignee FROM issues i
    JOIN issue_statuses s ON s.id=i.status_id LEFT JOIN issues p ON p.id=i.parent_id WHERE i.project_id=$1 ORDER BY i.number`,[f.projectId])).rows;
  const rows=await issues();
  assert.deepEqual(rows.map(({assignee:_assignee,...row})=>row),[
    {number:1,title:'Prepare press kit',parent:null,status:'Working on it'},
    {number:2,title:'Draft release',parent:1,status:'Готово'},
    {number:3,title:'Book venue',parent:null,status:'Stuck'}]);
  assert.deepEqual([rows[0]!.assignee,rows[2]!.assignee],[f.admin.id,null]);
  const bodies=await until(async()=>{
    const {rows}=await f.db.pool.query<{body:string}>(`SELECT c.body FROM issue_comments c JOIN issues i ON i.id=c.issue_id
      WHERE i.project_id=$1 ORDER BY c.created_at`,[f.projectId]);
    return rows.length===2?rows.map(row=>row.body):undefined;
  },'monday.com updates were not copied',12_000);
  assert.ok(bodies.some(body=>/Logo pack is/u.test(JSON.stringify(body))),JSON.stringify(bodies));
  assert.ok(bodies.some(body=>/Thanks!/u.test(JSON.stringify(body))),JSON.stringify(bodies));
  await until(async()=>(await f.db.pool.query(`SELECT FROM issue_attachments a JOIN issues i ON i.id=a.issue_id
    WHERE i.project_id=$1 AND a.name='logo.png'`,[f.projectId])).rowCount||undefined,'the item file was not copied',12_000);
  assert.deepEqual(f.monday.cdnAuthorization,[undefined]);
});

test('a monday.com board rescan brings item and update changes into Taskcup',async t=>{
  const f=await transfer(t);
  const now=new Date().toISOString();
  f.monday.venueName='Book a bigger venue';
  f.monday.venueUpdated=now;
  f.monday.updates.push({id:'770003',body:'<p>Venue <em>confirmed</em></p>',text_body:'Venue confirmed',created_at:now,updated_at:now,creator:lee,replies:[]});
  await f.wake();
  await until(async()=>(await f.rows()).some(row=>row.title==='Book a bigger venue')||undefined,'the renamed item was not picked up',15_000);
  await until(async()=>(await f.db.pool.query(`SELECT FROM issue_comments c JOIN issues i ON i.id=c.issue_id
    WHERE i.project_id=$1 AND c.body::text LIKE '%Venue%confirmed%'`,[f.projectId])).rowCount||undefined,
    'the new update was not picked up',15_000);
  assert.equal((await f.rows()).length,3);
});

test('https://developer.monday.com/api-reference/reference/long-text a description over 2,000 characters stays in Taskcup with its size in the report',async t=>{
  const f=await transfer(t);
  await f.idle();
  await f.control('enable-writeback');
  const {rows:[issue]}=await f.db.pool.query<{key:string}>(`SELECT p.key||'-'||i.number AS key FROM issues i JOIN projects p ON p.id=i.project_id
    WHERE i.project_id=$1 AND i.number=1`,[f.projectId]);
  const {descriptionVersion}=await response<{descriptionVersion:number}>(await f.request(f.admin,'/issues/'+issue!.key),200);
  const text='Проверить логотипы партнёров. '.repeat(81).trim();
  assert.equal(text.length,2429);
  await response(await f.request(f.admin,'/issues/'+issue!.key,'PATCH',{title:'Press kit for the launch',dueDate:'2025-02-20',description:text,descriptionVersion}),200);
  await f.wake();
  await until(async()=>f.monday.pressName==='Press kit for the launch'&&f.monday.pressDue==='2025-02-20'||undefined,
    'the title and the due date were held back by the description',20_000);
  const report=await until(async()=>(await f.db.pool.query<{warnings:string[]}>(`SELECT warning_codes AS warnings FROM peer_project_reports
    WHERE reason='writeback-failed' AND remote_id=$1`,[ids.press])).rows[0],'the refusal was not reported',20_000);
  assert.deepEqual(report.warnings,['description:too-long:2429:2000']);
  assert.equal(f.monday.pressText,'Collect logos and quotes','the source keeps its own description');
  assert.equal((await f.db.pool.query<{description:string}>('SELECT description FROM issues WHERE project_id=$1 AND number=1',[f.projectId])).rows[0]!.description,text);
});

test(columnsGuide+' a column choice changed after the import updates the same issues and keeps local edits',async t=>{
  const f=await transfer(t,state=>{state.columns=[...columns,...choiceColumns];});
  await f.idle();
  const read=async()=>(await f.db.pool.query<{id:string;number:number;title:string;status:string;priority:string|null;assignee:string|null;due:string|null}>(`
    SELECT i.id,i.number,i.title,s.name AS status,i.priority_id AS priority,i.assignee_id AS assignee,i.due_date::text AS due FROM issues i
    JOIN issue_statuses s ON s.id=i.status_id WHERE i.project_id=$1 ORDER BY i.number`,[f.projectId])).rows;
  const stage=async()=>(await f.db.pool.query<{value:unknown}>(`SELECT v.value FROM customfield_values v JOIN customfield_definitions d ON d.id=v.field_id
    JOIN issues i ON i.id=v.issue_id WHERE i.project_id=$1 AND i.number=1 AND d.name='Stage'`,[f.projectId])).rows;
  const before=await read(),transferred=await stage();
  assert.equal(transferred.length,1,'the column came as an ordinary field');
  assert.deepEqual([before[0]!.status,before[0]!.assignee,before[0]!.due],['Working on it',f.admin.id,'2025-02-14']);
  const {rows:[venue]}=await f.db.pool.query<{key:string}>(`SELECT p.key||'-'||i.number AS key FROM issues i JOIN projects p ON p.id=i.project_id
    WHERE i.project_id=$1 AND i.number=3`,[f.projectId]);
  await response(await f.request(f.admin,'/issues/'+venue!.key,'PATCH',{dueDate:'2025-05-05'}),200);

  const preview=(body:object={})=>f.request(f.admin,f.path+'/preview','POST',{...f.selection,...body});
  const picked=await response<ProjectSyncPreview>(await preview({columns:chosen}),200);
  assert.deepEqual(picked.columns?.slice(0,4).map(row=>row.selected),Object.values(chosen));
  assert.deepEqual(picked.options.statuses.slice(0,3).map(row=>row.id),['none','color_stage:0','color_stage:1']);
  const high=picked.targets.priorities.find(row=>row.name.toLowerCase()==='high')??picked.targets.priorities[0]!;
  const major=picked.targets.priorities.find(row=>row.id!==high.id)!;
  const people={[dana.id]:f.admin.id};
  const remap=(mapping:object,revision:string|undefined)=>f.request(f.admin,f.path+'/mapping','POST',{...f.selection,revision,
    mapping:{types:{},statuses:{},priorities:{},people,...mapping}});
  await response(await remap({columns:{status:'numbers'}},picked.mappingRevision),400);
  await response(await remap({columns:{labels:'tags'}},picked.mappingRevision),400);
  await response(await remap({columns:chosen,priorities:{'color_impact:7':major.id}},picked.mappingRevision),200);
  const after=await until(async()=>{
    const rows=await read();
    return rows[0]!.status==='Approved'?rows:undefined;
  },'the chosen columns did not reach transferred issues',20_000);
  await f.phase('changes');
  assert.deepEqual((await read()).map(row=>[row.id,row.number,row.title]),before.map(row=>[row.id,row.number,row.title]),'the issues are the same ones');
  assert.deepEqual([after[0]!.priority,after[0]!.assignee,after[0]!.due],[major.id,null,'2025-03-03'],'the editor has no account here');
  assert.deepEqual(await stage(),transferred,'a field that already holds the column keeps its value');
  const local=await read();
  assert.equal(local[1]!.status,before[1]!.status,'subitems keep the columns of their own board');
  assert.equal(local[2]!.due,'2025-05-05','a local edit is kept');

  f.monday.columns=[...columns,...choiceColumns.filter(column=>column.id!=='color_stage')];
  await f.wake();
  await until(async()=>(await f.status())?.state==='failed'||undefined,'the transfer went on without its status column',20_000);
  assert.ok((await f.status())!.problems.some(problem=>problem.reason==='unmapped'));
  assert.deepEqual((await read()).map(row=>row.status),local.map(row=>row.status),'transferred issues keep their statuses');
  const again=await response<ProjectSyncPreview>(await preview(),200);
  assert.deepEqual(again.columns?.slice(0,2).map(row=>[row.selected,row.missing??false]),[[null,true],['color_impact',false]]);
  await response(await remap({columns:chosen},again.mappingRevision),400);
  await response(await remap({priorities:{'7':high.id}},again.mappingRevision),200);
  const restored=await until(async()=>{
    const rows=await read();
    return rows[0]!.status==='Working on it'?rows:undefined;
  },'the transfer did not continue with the automatic columns',20_000);
  assert.deepEqual([restored[0]!.priority,restored[0]!.assignee,restored[0]!.due,restored[2]!.due],[high.id,f.admin.id,'2025-02-14','2025-05-05']);
});

test(columnsGuide+' a new due date column is read before it is written while edits go both ways',async t=>{
  const f=await transfer(t,state=>{state.columns=[...columns,...choiceColumns];});
  await f.idle();
  await f.control('enable-writeback');
  const due=async()=>(await f.db.pool.query<{due:string}>('SELECT due_date::text AS due FROM issues WHERE project_id=$1 AND number=1',[f.projectId])).rows[0]!.due;
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,f.path+'/preview','POST',{...f.selection,columns:{dueDate:'date_live'}}),200);
  await response(await f.request(f.admin,f.path+'/mapping','POST',{...f.selection,revision:preview.mappingRevision,
    mapping:{types:{},statuses:{},priorities:{},people:{},columns:{dueDate:'date_live'}}}),200);
  await until(async()=>await due()==='2025-03-03'||undefined,'the new column did not reach the issue',20_000);
  await f.idle();
  assert.deepEqual(f.monday.writes,[],'the change of the column writes nothing to the board');
  const {rows:[issue]}=await f.db.pool.query<{key:string}>(`SELECT p.key||'-'||i.number AS key FROM issues i JOIN projects p ON p.id=i.project_id
    WHERE i.project_id=$1 AND i.number=1`,[f.projectId]);
  await response(await f.request(f.admin,'/issues/'+issue!.key,'PATCH',{dueDate:'2025-03-20'}),200);
  await f.wake();
  await until(async()=>f.monday.pressLive==='2025-03-20'||undefined,'the edit did not reach the chosen column',20_000);
  assert.equal(f.monday.pressDue,'2025-02-14','the column used before stays as it was');
});

test(columnsGuide+' a column chosen after the board confirmed a write brings its date and gets only later edits',async t=>{
  const f=await transfer(t,state=>{state.columns=[...columns,...choiceColumns];});
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  const key=await issueKey(f,1),{descriptionVersion}=await response<{descriptionVersion:number}>(await f.request(f.admin,'/issues/'+key),200);
  await response(await f.request(f.admin,'/issues/'+key,'PATCH',{title:'Press kit for the launch',description:'Collect the quotes',descriptionVersion,
    dueDate:'2025-03-20'}),200);
  await until(async()=>f.monday.writes.length||undefined,'the edit did not reach the board',20_000);
  await f.idle();
  await chooseColumns(f,{dueDate:'date_live'});
  await until(async()=>await pressDue(f)==='2025-03-03'||undefined,'the date of the chosen column did not arrive',20_000);
  await f.idle();
  assert.deepEqual([f.monday.writes.length,f.monday.pressDue,f.monday.pressLive,await heldEdits(f)],[1,'2025-03-20','2025-03-03',[]]);
  await response(await f.request(f.admin,'/issues/'+key,'PATCH',{dueDate:'2025-03-25'}),200);
  await until(async()=>f.monday.pressLive==='2025-03-25'||undefined,'the next edit did not reach the chosen column',20_000);
  await f.idle();
  assert.deepEqual(f.monday.writes.slice(1).map(write=>write.values),[JSON.stringify({date_live:{date:'2025-03-25'}})]);
  assert.deepEqual([f.monday.pressName,f.monday.pressText,f.monday.pressDue],['Press kit for the launch','Collect the quotes','2025-03-20']);
});

async function issueKey(f:Awaited<ReturnType<typeof transfer>>,number:number) {
  const {rows:[issue]}=await f.db.pool.query<{key:string}>(`SELECT p.key||'-'||i.number AS key FROM issues i JOIN projects p ON p.id=i.project_id
    WHERE i.project_id=$1 AND i.number=$2`,[f.projectId,number]);
  return issue!.key;
}
async function chooseColumns(f:Awaited<ReturnType<typeof transfer>>,columns:Record<string,string>) {
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,f.path+'/preview','POST',{...f.selection,columns}),200);
  await response(await f.request(f.admin,f.path+'/mapping','POST',{...f.selection,revision:preview.mappingRevision,
    mapping:{types:{},statuses:{},priorities:{},people:{},columns}}),200);
}
const pressDue=async(f:Awaited<ReturnType<typeof transfer>>)=>(await f.db.pool.query<{due:string}>(
  'SELECT due_date::text AS due FROM issues WHERE project_id=$1 AND number=1',[f.projectId])).rows[0]!.due;
const heldEdits=async(f:Awaited<ReturnType<typeof transfer>>)=>(await f.db.pool.query<{warnings:string[]|null}>(
  "SELECT warning_codes AS warnings FROM peer_project_reports WHERE remote_id=$1 AND reason='held-edit'",[ids.press])).rows;

test(columnsGuide+' a due date edited for one column does not replace the dates of the column chosen while the transfer was paused',async t=>{
  const f=await transfer(t,state=>{state.columns=[...columns,...choiceColumns];});
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('pause');
  const key=await issueKey(f,1);
  await response(await f.request(f.admin,'/issues/'+key,'PATCH',{title:'Press kit for the launch',dueDate:'2025-03-20'}),200);
  await chooseColumns(f,{dueDate:'date_live'});
  await f.control('resume');
  await until(async()=>f.monday.pressName==='Press kit for the launch'||undefined,'the new title did not reach the board',20_000);
  await f.idle();
  assert.deepEqual([f.monday.pressDue,f.monday.pressLive],['2025-02-14','2025-03-03'],'the board keeps the dates of both columns');
  assert.equal(await pressDue(f),'2025-03-20','the edit is not lost');
  assert.deepEqual(await heldEdits(f),[{warnings:['dueDate']}]);

  await response(await f.request(f.admin,'/issues/'+key,'PATCH',{dueDate:'2025-03-25'}),200);
  await until(async()=>f.monday.pressLive==='2025-03-25'||undefined,'an edit made after the new column was read did not reach it',20_000);
  await f.idle();
  assert.deepEqual([f.monday.pressDue,await heldEdits(f)],['2025-02-14',[]]);
});

test(columnsGuide+' the edit kept back is named even when the first write of the other fields gets no answer',async t=>{
  const f=await transfer(t,state=>{state.columns=[...columns,...choiceColumns];});
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('pause');
  await response(await f.request(f.admin,'/issues/'+await issueKey(f,1),'PATCH',{title:'Press kit for the launch',dueDate:'2025-03-20'}),200);
  await chooseColumns(f,{dueDate:'date_live'});
  f.monday.writeReply={status:502,body:{}};
  await f.control('resume');
  await until(async()=>f.monday.writes.length||undefined,'the title was not sent',20_000);
  f.monday.writeReply=undefined;
  await until(async()=>f.monday.pressName==='Press kit for the launch'||undefined,'the title was not sent again',20_000);
  await f.idle();
  assert.ok(f.monday.writes.every(write=>!String(write.values).includes('date')),JSON.stringify(f.monday.writes));
  assert.deepEqual([await pressDue(f),await heldEdits(f)],['2025-03-20',[{warnings:['dueDate']}]]);
});

for (const lost of [false,true]) test(columnsGuide+' the same date in another column does not settle an edit'+(lost?' whose request got no answer':''),async t=>{
  const f=await transfer(t,state=>{state.columns=[...columns,...choiceColumns];});
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  if (lost) f.monday.writeReply={status:502,body:{}};
  else await f.control('pause');
  await response(await f.request(f.admin,'/issues/'+await issueKey(f,1),'PATCH',{dueDate:'2025-03-20'}),200);
  if (lost) {
    await until(async()=>(await f.passRow())?.last_problem==='retry'||undefined,'the request was not sent',20_000);
    await f.control('pause');
    assert.deepEqual([f.monday.writes.length,f.monday.pressDue],[1,'2025-02-14']);
    f.monday.writeReply=undefined;
  }
  f.monday.pressLive='2025-03-20';
  await chooseColumns(f,{dueDate:'date_live'});
  await f.control('resume');
  await f.idle();
  assert.deepEqual([f.monday.pressDue,await pressDue(f),await heldEdits(f)],['2025-02-14','2025-03-20',[{warnings:['dueDate']}]]);
  f.monday.pressLive='2025-03-21';
  await f.wake();
  await f.idle();
  assert.equal(await pressDue(f),'2025-03-20','the edit still belongs to the former column');
  await chooseColumns(f,{});
  await f.idle();
  assert.deepEqual([f.monday.pressDue,f.monday.pressLive,await pressDue(f),await heldEdits(f)],['2025-03-20','2025-03-21','2025-03-20',[]]);
});

test(columnsGuide+' an edit kept back for its column does not stop the status, the assignee and the priority of the issue',async t=>{
  const f=await transfer(t,state=>{state.columns=[...columns,...choiceColumns];});
  const read=async()=>(await f.db.pool.query<{status:string;assignee:string|null;due:string}>(`SELECT s.name AS status,i.assignee_id AS assignee,
    i.due_date::text AS due FROM issues i JOIN issue_statuses s ON s.id=i.status_id WHERE i.project_id=$1 AND i.number=1`,[f.projectId])).rows[0];
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  assert.deepEqual(await read(),{status:'Working on it',assignee:f.admin.id,due:'2025-02-14'});
  await f.control('pause');
  await response(await f.request(f.admin,'/issues/'+await issueKey(f,1),'PATCH',{dueDate:'2025-03-20'}),200);
  await chooseColumns(f,{dueDate:'date_live',status:'color_stage',assignee:'people_editor'});
  await f.control('resume');
  await f.idle();
  assert.deepEqual([await read(),await heldEdits(f)],[{status:'Approved',assignee:null,due:'2025-03-20'},[{warnings:['dueDate']}]]);
  await chooseColumns(f,{});
  await f.idle();
  assert.deepEqual([await read(),f.monday.pressDue,await heldEdits(f)],
    [{status:'Working on it',assignee:null,due:'2025-03-20'},'2025-03-20',[]]);
});

test(columnsGuide+' edits of every field waiting while all columns change write nothing to the board',async t=>{
  const f=await transfer(t,state=>{state.columns=[...columns,...choiceColumns];});
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('pause');
  const low=(await f.db.pool.query<{id:string}>(`SELECT id FROM project_issue_priorities WHERE project_id=$1
    AND id<>(SELECT priority_id FROM issues WHERE project_id=$1 AND number=1) LIMIT 1`,[f.projectId])).rows[0]!.id;
  await response(await f.request(f.admin,'/issues/'+await issueKey(f,1),'PATCH',{dueDate:'2025-03-20',priorityId:low,assigneeId:null}),200);
  await chooseColumns(f,chosen);
  await f.control('resume');
  await f.idle();
  assert.deepEqual(f.monday.writes,[]);
  const {rows:[issue]}=await f.db.pool.query('SELECT due_date::text AS due,priority_id AS priority,assignee_id AS assignee FROM issues WHERE project_id=$1 AND number=1',[f.projectId]);
  assert.deepEqual(issue,{due:'2025-03-20',priority:low,assignee:null});
  assert.equal((await heldEdits(f)).length,1);
});

test(columnsGuide+' a due date does not go to another column that took the place of an archived one',async t=>{
  const deadline={...choiceColumns.find(column=>column.id==='date_live')!,title:'Publication deadline'};
  const others=choiceColumns.filter(column=>column.id!=='date_live');
  const f=await transfer(t,state=>{state.columns=[...columns,...others,deadline];});
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('pause');
  await response(await f.request(f.admin,'/issues/'+await issueKey(f,1),'PATCH',{dueDate:'2025-03-20'}),200);
  f.monday.columns=[...columns.map(column=>column.id==='date4'?{...column,archived:true}:column),...others,deadline];
  await f.control('resume');
  await f.idle();
  assert.deepEqual([f.monday.writes,await pressDue(f)],[[],'2025-03-20']);
  assert.equal((await heldEdits(f)).length,1);
  f.monday.pressLive='2025-03-11';
  for (let round=0;round<2;round++) {await f.wake();await f.idle();}
  assert.deepEqual([f.monday.writes,await pressDue(f)],[[],'2025-03-20'],'a change of the other column does not take the edit away');
  assert.deepEqual(await heldEdits(f),[{warnings:['dueDate']}]);
});

test(columnsGuide+' a due date kept back is written once its own column is back, and the rounds before that read no item again',async t=>{
  const f=await transfer(t,state=>{state.columns=[...columns,...choiceColumns];});
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('pause');
  await response(await f.request(f.admin,'/issues/'+await issueKey(f,1),'PATCH',{dueDate:'2025-03-20'}),200);
  await chooseColumns(f,{dueDate:'date_live'});
  await f.control('resume');
  await f.idle();
  assert.deepEqual([await pressDue(f),await heldEdits(f)],['2025-03-20',[{warnings:['dueDate']}]]);
  f.monday.operations.length=0;
  for (let round=0;round<2;round++) {await f.wake();await f.idle();}
  assert.ok(f.monday.operations.includes('TaskcupItems'));
  assert.ok(!f.monday.operations.includes('TaskcupItem'),'an edit that waits is not compared again and again');
  assert.deepEqual([f.monday.writes,await heldEdits(f)],[[],[{warnings:['dueDate']}]]);
  await chooseColumns(f,{});
  await f.idle();
  assert.deepEqual([f.monday.pressDue,f.monday.pressLive,await pressDue(f),f.monday.writes.length],['2025-03-20','2025-03-03','2025-03-20',1]);
  assert.deepEqual(await heldEdits(f),[]);
});

test(columnsGuide+' an edit whose column was never recorded stays disputed until the dates match',async t=>{
  const deadline={...choiceColumns.find(column=>column.id==='date_live')!,title:'Publication deadline'};
  const f=await transfer(t,state=>{state.columns=[...columns,...choiceColumns.filter(column=>column.id!=='date_live'),deadline];});
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('pause');
  await f.db.pool.query("UPDATE peer_sync_bindings SET baseline=jsonb_set(baseline,'{mappings}','{}')");
  const key=await issueKey(f,1);
  await response(await f.request(f.admin,'/issues/'+key,'PATCH',{dueDate:'2025-03-20'}),200);
  f.monday.columns=f.monday.columns.map(column=>column.id==='date4'?{...column,title:'Production date'}:column);
  await f.control('resume');
  await f.idle();
  assert.deepEqual([f.monday.writes,f.monday.pressDue,f.monday.pressLive,await pressDue(f)],[[],'2025-02-14','2025-03-03','2025-03-20']);
  assert.deepEqual(await writeProblems(f),[{reason:'conflict',warning_codes:['dueDate']}]);
  await response(await f.request(f.admin,'/issues/'+key,'PATCH',{dueDate:'2025-03-25'}),200);
  await f.wake();
  await f.idle();
  assert.deepEqual([await pressDue(f),f.monday.pressLive,f.monday.writes,await writeProblems(f)],
    ['2025-03-25','2025-03-03',[],[{reason:'conflict',warning_codes:['dueDate']}]]);
  f.monday.pressLive='2025-03-25';
  await f.wake();
  await f.idle();
  assert.deepEqual([f.monday.pressDue,await writeProblems(f)],['2025-02-14',[]]);
});

for (const unanswered of [false,true]) test(columnsGuide+' equal dates in a newly chosen column settle a disputed date'+(unanswered?' whose request had no reply':''),async t=>{
  const f=await transfer(t,state=>{state.columns=[...columns,...choiceColumns];});
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  f.monday.writeReply=unanswered?{status:502,body:{}}:{status:200,body:{data:null,
    errors:[{message:'Column value is invalid',extensions:{code:'ColumnValueException',status_code:200}}]}};
  const key=await issueKey(f,1),due=async(dueDate:string)=>response(await f.request(f.admin,'/issues/'+key,'PATCH',{dueDate}),200);
  await due('2025-03-20');
  await until(async()=>(unanswered?(await f.passRow())?.last_problem==='retry':(await writeProblems(f)).length>0)||undefined,'the date was not refused',20_000);
  await f.control('pause');
  f.monday.pressDue='2025-04-04';
  f.monday.writeReply=undefined;
  f.monday.writes.length=0;
  await f.control('resume');
  await f.idle();
  await f.wake();
  await f.idle();
  assert.ok((await writeProblems(f)).some(row=>row.reason==='conflict'));
  await chooseColumns(f,{dueDate:'date_live'});
  await f.idle();
  assert.deepEqual([f.monday.writes,await pressDue(f)],[[],'2025-03-20']);

  f.monday.pressLive='2025-03-20';
  for (let round=0;round<2;round++) {await f.wake();await f.idle();}
  assert.deepEqual([f.monday.writes,await writeProblems(f)],[[],[]]);
  await due('2025-06-06');
  await until(()=>f.monday.pressLive==='2025-06-06'||undefined,'the next date did not reach the chosen column',20_000);
  await f.idle();
  assert.deepEqual([f.monday.pressDue,f.monday.writes.length,await writeProblems(f)],['2025-04-04',1,[]]);
});

test(columnsGuide+' reading an item records the column of its due date, and an edit made after that is written',async t=>{
  const f=await transfer(t);
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.db.pool.query("UPDATE peer_sync_bindings SET baseline=jsonb_set(baseline,'{mappings}','{}')");
  await f.wake();
  await f.idle();
  await response(await f.request(f.admin,'/issues/'+await issueKey(f,1),'PATCH',{dueDate:'2025-03-20'}),200);
  await until(async()=>f.monday.pressDue==='2025-03-20'||undefined,'the edit did not reach the board',20_000);
  await f.idle();
  assert.deepEqual(await heldEdits(f),[]);
});

test(columnsGuide+' a column that gave way to another one and came back keeps the field values it brought',async t=>{
  const f=await transfer(t,state=>{state.columns=[...columns,...choiceColumns];});
  await f.idle();
  const statusField=async()=>(await f.db.pool.query<{value:unknown}>(`SELECT v.value FROM customfield_values v
    JOIN peer_project_environment_refs r ON r.local_id=v.field_id AND r.kind='field' AND r.remote_id='status'
    JOIN issues i ON i.id=v.issue_id WHERE i.project_id=$1 AND i.number=1`,[f.projectId])).rows;
  await chooseColumns(f,{status:'color_stage'});
  await f.idle();
  const transferred=await statusField();
  assert.equal(transferred.length,1,'the column without its role came as a field');
  await chooseColumns(f,{});
  await f.idle();
  assert.deepEqual(await statusField(),transferred);
  assert.deepEqual((await f.db.pool.query("SELECT reason FROM peer_project_reports WHERE remote_id='field:status'")).rows,[{reason:'kept-field'}]);
});

const multiLevel='https://developer.monday.com/api-reference/docs/working-with-multi-level-boards';
const fieldValues=async(f:Awaited<ReturnType<typeof transfer>>,id:string)=>(await f.db.pool.query<{value:unknown}>(`SELECT v.value FROM customfield_values v
  JOIN peer_project_environment_refs r ON r.local_id=v.field_id AND r.kind='field' JOIN customfield_definitions d ON d.id=v.field_id
  JOIN issues i ON i.id=v.issue_id WHERE r.remote_id=$1 AND customfield_visible(d,i.project_id,i.type_id)`,[id])).rows.map(row=>row.value);
const unmapped=async(f:Awaited<ReturnType<typeof transfer>>,reason='unmapped')=>(await f.db.pool.query<{warnings:string[]}>(
  'SELECT coalesce(lost_values,warning_codes) AS warnings FROM peer_project_reports WHERE remote_id=$1 AND reason=$2',[ids.press,reason])).rows[0]?.warnings;
const pressIssue=async(f:Awaited<ReturnType<typeof transfer>>)=>(await f.db.pool.query<{status:string;priority:string;assignee:string|null;description:string;labels:string[];due:string|null}>(`
  SELECT s.name AS status,i.priority_id AS priority,i.assignee_id AS assignee,i.description,i.labels,i.due_date::text AS due FROM issues i
  JOIN issue_statuses s ON s.id=i.status_id WHERE i.project_id=$1 AND i.number=1`,[f.projectId])).rows[0]!;

test(columnsGuide+' columns the board names while its items come without them are unread: nothing is erased, and the report names them',async t=>{
  const f=await transfer(t);
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.db.pool.query('UPDATE customfield_definitions SET required=true');
  const before=await pressIssue(f);
  assert.deepEqual([await fieldValues(f,'text_mkx1'),await fieldValues(f,'numbers'),before.due],[['MK-7'],[5],'2025-02-14']);
  f.monday.closedValues=new Set(['text_mkx1','numbers','date4','status','priority','person','tags','long_text']);
  for (let round=0;round<2;round++) {await f.wake();await f.idle();}
  assert.deepEqual([await fieldValues(f,'text_mkx1'),await fieldValues(f,'numbers'),await pressIssue(f)],[['MK-7'],[5],before]);
  assert.deepEqual(await unmapped(f),['status','priority','assignee','labels','description','dueDate']);
  assert.deepEqual(await unmapped(f,'unread-field'),columns.filter(column=>['text_mkx1','numbers'].includes(column.id)).map(column=>column.title));
  assert.deepEqual(f.monday.writes,[]);
  f.monday.closedValues=undefined;
  f.monday.pressDue='2025-02-21';
  await f.wake();
  await until(async()=>await pressDue(f)==='2025-02-21'||undefined,'the date that can be read again did not arrive',20_000);
  await f.idle();
  assert.equal(await unmapped(f),undefined);
});

test(columnsGuide+' a column missing from the list while the items still bring its values is not closed',async t=>{
  const f=await transfer(t);
  await f.idle();
  await f.db.pool.query('UPDATE customfield_definitions SET required=true');
  f.monday.columns=columns.filter(column=>column.id!=='text_mkx1');
  for (let round=0;round<3;round++) {await f.wake();await f.idle();await f.later();}
  const reports=async()=>(await f.db.pool.query<{reason:string}>("SELECT reason FROM peer_project_reports WHERE remote_id='field:text_mkx1'")).rows.map(row=>row.reason);
  assert.deepEqual([await fieldValues(f,'text_mkx1'),await reports()],[['MK-7'],['partial-list']]);
  f.monday.closedValues=new Set(['text_mkx1']);
  for (let round=0;round<2;round++) {await f.wake();await f.idle();await f.later();}
  assert.deepEqual([await fieldValues(f,'text_mkx1'),await reports()],[[],['unlisted-field']],'no item brings them any more');
});

test(multiLevel+' columns with rollup keep bringing their values, also the required ones, after rollup is switched on',async t=>{
  const f=await transfer(t,state=>{state.subitems='multi-level';state.columns=multiLevelColumns;});
  await f.idle();
  await f.db.pool.query('UPDATE customfield_definitions SET required=true');
  const statuses=async()=>(await f.db.pool.query<{name:string}>(`SELECT s.name FROM issues i JOIN issue_statuses s ON s.id=i.status_id
    WHERE i.project_id=$1 ORDER BY i.number`,[f.projectId])).rows.map(row=>row.name);
  const before=await statuses();
  assert.ok(new Set(before).size===3,before.join());
  assert.deepEqual([await fieldValues(f,'numbers'),await pressDue(f),before],[[5],'2025-02-14',before]);
  f.monday.rollup=new Set(['numbers','date4','status','priority','color_stage']);
  await f.wake();
  await f.idle();
  assert.deepEqual([await fieldValues(f,'numbers'),await pressDue(f),await statuses()],[[5],'2025-02-14',before]);
  assert.equal(await unmapped(f),undefined);
  f.monday.pressDue='2025-02-28';
  await f.wake();
  await until(async()=>await pressDue(f)==='2025-02-28'||undefined,'the summed up date did not arrive',20_000);
});

test(multiLevel+' a status that sums up different statuses of the subitems is none of them',async t=>{
  const f=await transfer(t,state=>{state.subitems='multi-level';state.columns=multiLevelColumns;});
  await f.idle();
  const before=await pressIssue(f);
  f.monday.rollup=new Set(['status']);
  f.monday.childStatuses=[{key:'0',count:1},{key:'1',count:2}];
  await f.wake();
  await f.idle();
  assert.deepEqual([await pressIssue(f),await unmapped(f)],[before,['status']]);
  f.monday.childStatuses=[{key:'1',count:3}];
  await f.wake();
  await until(async()=>(await pressIssue(f)).status==='Готово'||undefined,'the status all subitems share did not arrive',20_000);
});

test(multiLevel+' a due date summed up from the subitems takes no edit: monday.com answers success and changes nothing',async t=>{
  const f=await transfer(t,state=>{state.subitems='multi-level';state.columns=multiLevelColumns;state.rollup=new Set(['date4']);});
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await response(await f.request(f.admin,'/issues/'+await issueKey(f,1),'PATCH',{title:'Press kit for the launch',dueDate:'2025-03-20'}),200);
  await until(async()=>f.monday.pressName==='Press kit for the launch'||undefined,'the title did not reach the board',20_000);
  await f.idle();
  assert.deepEqual([f.monday.pressDue,await pressDue(f)],['2025-02-14','2025-03-20']);
  assert.deepEqual((await f.db.pool.query("SELECT warning_codes AS warnings FROM peer_project_reports WHERE reason='writeback-failed'")).rows,
    [{warnings:['dueDate:calculated']}]);
});

test(multiLevel+' a subitem of a multi-level board has the columns of the board, its status, due date and parent',async t=>{
  const {source,state}=await setup(t);
  state.subitems='multi-level';
  state.columns=multiLevelColumns;
  const picked={...project,columns:{dueDate:'date_live'}};
  const environment=await source.environment!(picked);
  assert.deepEqual(environment.types?.map(type=>type.id),['item','subitem']);
  const page=await source.issues(picked,start,{...context,environment});
  const rows=page.items.map(row=>row.availability==='available'&&[row.id,row.type.id,row.parent?.id,row.status.id,row.dueDate,row.nested?row.links[0]?.other.id:undefined]);
  assert.deepEqual(rows,[[ids.press,'item',undefined,'0','2025-03-03',undefined],[ids.draft,'subitem',ids.press,'1','2025-02-28',undefined],
    [ids.quote,'subitem',ids.press,'0','2025-02-27',ids.draft]],'a deeper subitem moves under the item and keeps a link to the subitem it was under');
});

for (const {name,present,subitems,choice} of [
  {name:'classic board',present:columns,subitems:'own-board' as const,choice:undefined},
  {name:'classic board whose subitems board is closed',present:columns,subitems:'closed-board' as const,choice:undefined},
  {name:'multi-level board',present:multiLevelColumns,subitems:'multi-level' as const,choice:undefined},
  {name:'multi-level board with chosen columns',present:multiLevelColumns,subitems:'multi-level' as const,choice:chosen},
]) test(multiLevel+' the scan and a single read give the same item of a '+name,async t=>{
  const {source,state}=await setup(t);
  state.columns=present;
  state.subitems=subitems;
  await assertSameRecords(source,{...project,...choice&&{columns:choice}});
});

test(columnsGuide+' columns chosen before the import are not offered again as new fields',async t=>{
  withWebhookEnv(t);
  const fixture=await mondayFixture(t);
  fixture.state.columns=[...columns,...choiceColumns];
  const f=await passFixture(t,local=>connect(local,fixture.base),{provider:'monday',name:'Launch workspace',baseUrl:'https://company.monday.com',
    remoteProject:board.id,credential:{kind:'token',token:'monday-fixture'}});
  const preview=await response<ProjectSyncPreview>(await f.request(f.admin,f.path+'/preview','POST',{...f.selection,columns:chosen}),200);
  const suggested=new Map(preview.fields?.map(field=>[field.id,field.suggested]));
  assert.deepEqual(['color_stage','color_impact','date_live','people_editor','status'].map(id=>suggested.get(id)),['skip','skip','skip',null,null],
    'an issue has one assignee, so a people column also stays a field with everyone in it');
  await response(await f.request(f.admin,f.path+'/start','POST',{...f.selection,confirmUnrestricted:true,
    mapping:{types:{},statuses:{},priorities:{},people:{},columns:{status:'gone'}}}),400);
  await response(await f.request(f.admin,f.path+'/start','POST',{...f.selection,confirmUnrestricted:true,mapping:{types:{},statuses:{},priorities:{},
    people:{[lee.id]:f.admin.id},columns:chosen,fields:{color_stage:'skip',color_impact:'skip',date_live:'skip'}}}),200);
  await f.phase('changes');
  const projectId=(await f.status())!.projectId;
  const {rows:[press]}=await f.db.pool.query<object>(`SELECT s.name AS status,i.assignee_id AS assignee,i.due_date::text AS due FROM issues i
    JOIN issue_statuses s ON s.id=i.status_id WHERE i.project_id=$1 AND i.number=1`,[projectId]);
  assert.deepEqual(press,{status:'Approved',assignee:f.admin.id,due:'2025-03-03'});
});

// https://developer.monday.com/api-reference/reference/items-page returns up to the page limit of items at once; each item and
// subitem is checked on its own, so one the transfer cannot read is reported and the rest of the board still moves.
test(docs+'items-page reports an item it cannot read and keeps the rest of the page',async t=>{
  const {source,state}=await setup(t);
  const environment=await source.environment!(project);
  const label='Launch '.repeat(60).trim();
  const odd=(id:string,name:string)=>({id,name,state:'active',created_at:'2025-02-05T09:00:00Z',updated_at:'2025-02-05T09:00:00Z',creator:null,
    group:{id:'topics',title:'This week'},updates:[],assets:[],
    column_values:[{id:'dropdown_mkx2',type:'dropdown',text:label,value:JSON.stringify({ids:[1]}),values:[{id:1,label}]}]});
  state.extraItems=[{...odd('9120000004','Venue walk-through'),subitems:[]},{id:'9120000005',name:'Print badges',state:'active',
    created_at:'2025-02-06T09:00:00Z',updated_at:null,creator:null,group:{id:'topics',title:'This week'},column_values:[],updates:[],assets:[],subitems:[]}];
  state.extraSubitems=[odd('9120000006','Order banner')];
  const first=await source.issues(project,start,{...context,environment});
  assert.deepEqual(first.items.map(row=>row.id),[ids.press,ids.draft,'9120000005']);
  assert.deepEqual(first.problems?.map(problem=>[problem.id,problem.reason]).sort(),[['9120000004','invalid-record'],['9120000006','invalid-record']]);
  assert.ok(first.next,'the scan goes on to the next page');
});

async function waitingDate(t:TestContext) {
  const f=await transfer(t,state=>{state.columns=[...columns,...choiceColumns];});
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('pause');
  const path='/issues/'+await issueKey(f,1);
  const edit=(dueDate:string)=>f.request(f.admin,path,'PATCH',{dueDate}).then(reply=>response(reply,200));
  await edit('2025-03-20');
  await chooseColumns(f,{dueDate:'date_live'});
  await f.control('resume');
  await f.idle();
  assert.deepEqual([f.monday.writes,await pressDue(f),await heldEdits(f)],[[],'2025-03-20',[{warnings:['dueDate']}]]);
  return {...f,edit};
}

test('re-editing the old date targets the active column',async t=>{
  const f=await waitingDate(t);
  await f.edit('2025-02-14');
  for (let turn=0;turn<2;turn++) {await f.wake();await f.idle();}
  assert.deepEqual([f.monday.pressDue,f.monday.pressLive,await pressDue(f),f.monday.writes.length,await heldEdits(f)],
    ['2025-02-14','2025-02-14','2025-02-14',1,[]]);
});

test('a returning column with a third date reports a conflict and accepts the other fields',async t=>{
  const f=await waitingDate(t);
  f.monday.pressDue='2025-04-04';
  f.monday.pressName='Changed title on the board';
  await chooseColumns(f,{});
  await f.idle();
  await f.wake();
  await f.idle();
  assert.deepEqual([await pressDue(f),f.monday.pressDue,f.monday.writes,(await f.rows())[0]?.title],
    ['2025-03-20','2025-04-04',[],'Changed title on the board']);
  assert.deepEqual((await f.db.pool.query("SELECT warning_codes FROM peer_project_reports WHERE remote_id=$1 AND reason='conflict'",
    [ids.press])).rows,[{warning_codes:['dueDate']}]);
});

test('a parked 1.3.0 title cannot overwrite a newer board title',async t=>{
  const f=await transfer(t);
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('pause');
  await response(await f.request(f.admin,'/issues/'+await issueKey(f,1),'PATCH',{title:'Refused title'}),200);
  // A refusal in 1.3.0 kept the pre-edit local hash and baseline, with no column ids or held fields.
  await f.db.pool.query(`UPDATE peer_sync_bindings SET state='field-conflict',sync_ready_at='infinity',
    baseline=jsonb_set(baseline,'{mappings}','{}') WHERE remote_id=$1`,[ids.press]);
  f.monday.pressName='Newer board title';
  f.monday.pressDue='2025-04-04';
  await f.control('resume');
  await f.idle();
  assert.deepEqual([f.monday.pressName,f.monday.writes,(await f.rows())[0]?.title,await pressDue(f)],
    ['Newer board title',[],'Refused title','2025-04-04']);
  assert.deepEqual((await f.db.pool.query("SELECT warning_codes FROM peer_project_reports WHERE remote_id=$1 AND reason='conflict'",
    [ids.press])).rows,[{warning_codes:['title']}]);
});

test('an unanswered 1.3.0 write preserves a later revert',async t=>{
  const f=await transfer(t);
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  const path='/issues/'+await issueKey(f,1);
  f.monday.writeReply={status:502,body:{}};
  await response(await f.request(f.admin,path,'PATCH',{dueDate:'2025-03-20'}),200);
  await until(async()=>(await f.passRow())?.last_problem==='retry'||undefined,'missing retry',20_000);
  await f.control('pause');
  f.monday.pressDue='2025-03-20';
  f.monday.writeReply=undefined;
  const {rowCount}=await f.db.pool.query(`UPDATE peer_sync_bindings SET baseline=jsonb_set(baseline#-'{pending,places}','{mappings}','{}')
    WHERE remote_id=$1 AND baseline->'pending'->'fields' ? 'dueDate'`,[ids.press]);
  assert.equal(rowCount,1);
  await response(await f.request(f.admin,path,'PATCH',{dueDate:'2025-02-14'}),200);
  await f.control('resume');
  await f.idle();
  assert.deepEqual([await pressDue(f),f.monday.pressDue,f.monday.writes.length],['2025-02-14','2025-02-14',2]);
});

const writeProblems=async(f:Awaited<ReturnType<typeof transfer>>)=>(await f.db.pool.query(`SELECT reason,warning_codes FROM peer_project_reports
  WHERE remote_id=$1 AND reason IN ('conflict','held-edit','writeback-failed') ORDER BY reason`,[ids.press])).rows;

for (const due of ['2025-02-14','2025-03-20']) test('legacy date conflict requires equality after the source switches to '+due,async t=>{
  const f=await transfer(t,state=>{state.columns=[...columns,...choiceColumns];});
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  await f.control('pause');
  await f.db.pool.query("UPDATE peer_sync_bindings SET baseline=jsonb_set(baseline,'{mappings}','{}')");
  await response(await f.request(f.admin,'/issues/'+await issueKey(f,1),'PATCH',{dueDate:'2025-03-20'}),200);
  f.monday.pressDue='2025-04-04';
  await f.control('resume');
  await f.idle();
  const first=await writeProblems(f);
  f.monday.pressDue=due;
  await f.wake();
  await f.idle();
  assert.deepEqual(first,[{reason:'conflict',warning_codes:['dueDate']}]);
  assert.deepEqual([f.monday.pressDue,f.monday.writes,await writeProblems(f)],[due,[],due==='2025-02-14'?first:[]]);
  if (due==='2025-02-14') {
    f.monday.pressDue='2025-03-20';
    await f.wake();
    await f.idle();
    assert.deepEqual(await writeProblems(f),[]);
  }
  f.monday.pressDue='2025-05-05';
  await f.wake();
  await f.idle();
  assert.equal(await pressDue(f),'2025-05-05');
});

test('missing description column reports the write refusal',async t=>{
  const f=await transfer(t,state=>{state.columns=columns.filter(column=>column.id!=='long_text');});
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  const path='/issues/'+await issueKey(f,1);
  const {descriptionVersion}=await response<{descriptionVersion:number}>(await f.request(f.admin,path),200);
  await response(await f.request(f.admin,path,'PATCH',{description:'Call the venue',descriptionVersion}),200);
  await f.idle();
  f.monday.pressName='New press kit';
  await f.wake();
  await f.idle();
  assert.deepEqual([(await f.rows())[0]?.title,f.monday.writes,await writeProblems(f)],
    ['New press kit',[],[{reason:'writeback-failed',warning_codes:['description:missing-column']}]]);
});
