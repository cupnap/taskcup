import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {text as readText} from 'node:stream/consumers';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncPreview} from '@taskcup/shared';
import {connectMondayProjectSource} from '../src/modules/peer-sync/providers/monday-project';
import {SourceFailure,type ProjectSource} from '../src/modules/peer-sync/project-source';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {board,boardKey,ids,keys,lee,mondayFixture} from './fixtures/project-source-monday';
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
    ['__group__','single'],['text_mkx1','text'],['numbers','number']]);
  const first=await source.issues(project,start,{...context,environment});
  assert.deepEqual(first.items.map(row=>row.availability==='available'?[row.key,row.type.id,row.parent?.key??null,row.status.name]:row.id),[
    [keys.press,'item',null,'Working on it'],[keys.draft,'subitem',keys.press,'Done']]);
  const press=first.items[0]!;
  if (press.availability!=='available') throw Error('missing item');
  assert.equal(press.title,'Prepare press kit');
  assert.equal(press.description.text,'Collect logos and quotes');
  assert.deepEqual(press.assignee,dana);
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

async function transfer(t:TestContext) {
  withWebhookEnv(t);
  const fixture=await mondayFixture(t);
  let source:ProjectSource|undefined;
  const lazy=new Proxy({} as ProjectSource,{get:(_target,name)=>{
    const value=(source as unknown as Record<PropertyKey,unknown>)[name];
    return typeof value==='function'?value.bind(source):value;
  }});
  const f=await passFixture(t,lazy,{provider:'monday',name:'Launch workspace',baseUrl:'https://company.monday.com',
    remoteProject:board.id,credential:{kind:'token',token:'monday-fixture'}});
  source=await connect(f,fixture.base);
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
