import assert from 'node:assert/strict';
import {test,type Mock,type TestContext} from 'node:test';
import type {ProjectSyncStatus} from '@taskcup/shared';
import {ProjectSources} from '../src/modules/peer-sync/project-sources';
import {sourceMarkdown} from '../src/modules/peer-sync/providers/writeback-text';
import {SourceFailure,type ProjectSource,type SourceCheckpoint,type SourceIssueIdentity,type SourcePatch,
  type SourceProject} from '../src/modules/peer-sync/project-source';
import {origin,passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

const github={provider:'github',name:'Repository',baseUrl:'https://api.github.example',remoteProject:origin.id,
  credential:{kind:'token',token:'fixture'} as object};
type Remote={title?:string;markdown?:string;updated?:string};

// A source that writes through its own connection; each hook fails one request the way the provider documentation describes.
class WritingSource extends PassSource {
  override capabilities:ProjectSource['capabilities']={changes:'cursor',webhooks:false,writeBack:'source',writableFields:['title','description']};
  remote=new Map<string,Remote>();
  patches:(SourcePatch & {id:string})[]=[];
  reads:string[]=[];
  gate:Promise<void>=Promise.resolve();
  failRead:(id:string)=>SourceFailure|undefined=()=>undefined;
  failWrite:(id:string)=>SourceFailure|undefined=()=>undefined;
  override issue=(number:number)=>{
    const base=sourceIssue(number),state=this.remote.get(base.id)??{};
    const text=state.markdown??base.description.text;
    return {...base,title:state.title??base.title,updated:state.updated??base.updated,description:{text,warnings:[],pairText:text}};
  };
  async readIssue(_project:SourceProject,issue:SourceIssueIdentity) {
    this.reads.push(issue.id);
    if (this.mode==='offline') throw new SourceFailure('retry',60_000);
    await this.gate;
    const failure=this.failRead(issue.id);
    if (failure) throw failure;
    return this.issue(Number(issue.key.split('-')[1]));
  }
  async checkWriteAccess() {}
  async writeBack(_project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch) {
    const failure=this.failWrite(issue.id);
    if (failure) throw failure;
    this.patches.push({...patch,id:issue.id});
    const state=this.remote.get(issue.id)??{};
    this.remote.set(issue.id,{...state,...patch.title!==undefined&&{title:patch.title},
      ...patch.description&&{markdown:sourceMarkdown(patch.description)},updated:new Date().toISOString()});
  }
}

async function twoWay(t:TestContext,count=1) {
  const f=await passFixture(t,new WritingSource(count),github);
  await f.start();
  await f.idle();
  assert.equal((await f.control('enable-writeback')).pass?.direction,'both');
  return f;
}
type Fixture=Pick<Awaited<ReturnType<typeof twoWay>>,'db'|'site'|'status'|'request'|'admin'>;
const issueRow=async(f:Fixture,number=1)=>(await f.db.pool.query<{title:string;doc:string;description:string;state:string;parked:boolean;failures:number}>(`
  SELECT i.title,i.description_doc::text AS doc,i.description,b.state,b.sync_ready_at='infinity' AS parked,b.sync_failures AS failures
  FROM issues i JOIN peer_sync_bindings b ON b.issue_id=i.id JOIN peer_project_passes p ON p.site_id=b.site_id
  WHERE p.source_site_id=$1 AND i.number=$2`,[f.site.id,number])).rows[0]!;
const conflicts=async(f:Fixture)=>(await f.db.pool.query<{field:string;winner:string}>(`
  SELECT h.old_value#>>'{}' AS field,h.new_value#>>'{}' AS winner FROM issue_history h JOIN issues i ON i.id=h.issue_id
  WHERE i.project_id=$1 AND h.field='peerSync.conflict' ORDER BY h.created_at`,[(await f.status())!.projectId])).rows;
const problems=async(f:Fixture)=>((await f.status()) as ProjectSyncStatus['pass'])?.problems??[];
const patch=(f:Fixture,path:string,body:object)=>f.request(f.admin,path,'PATCH',body).then(res=>assert.equal(res.status,200));
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));

test('a write whose confirming read fails is acknowledged on the next turn instead of becoming a source edit',async t=>{
  const f=await twoWay(t);
  let confirm=false;
  f.source.failRead=()=>confirm?(confirm=false,new SourceFailure('retry')):undefined;
  f.source.failWrite=()=>{confirm=true;return undefined;};
  const {descriptionVersion}=await (await f.request(f.admin,'/issues/SHOP-1')).json() as {descriptionVersion:number};
  await patch(f,'/issues/SHOP-1',{description:'Сверить **накладные** и пломбы',descriptionVersion});
  await until(()=>f.source.patches[0],'the edit did not reach the source',15_000);
  await until(async()=>(await issueRow(f)).parked||undefined,'the interrupted write was not acknowledged',20_000);
  assert.equal(f.source.patches.length,1,'the landed write is not repeated');
  assert.deepEqual(await conflicts(f),[],'the source copy of the written description is not a conflicting edit');
  assert.match((await issueRow(f)).doc,/"strong"/u,'the Taskcup document keeps its formatting');
});

test('an incoming source value does not overwrite a Taskcup edit made during the exchange',async t=>{
  const f=await twoWay(t);
  const id=sourceIssue(1).id;
  f.source.remote.set(id,{title:'Название из источника',updated:new Date(Date.now()-60_000).toISOString()});
  let release=()=>{};
  f.source.gate=new Promise<void>(resolve=>{release=resolve;});
  t.after(()=>release());
  const reads=f.source.reads.length;
  await patch(f,'/issues/SHOP-1',{labels:['склад']});
  await until(()=>f.source.reads.length>reads||undefined,'the exchange did not start',15_000);
  await patch(f,'/issues/SHOP-1',{title:'Правка во время обмена'});
  f.source.gate=Promise.resolve();
  release();
  await until(()=>f.source.patches.find(p=>p.title==='Правка во время обмена'),'the Taskcup edit made during the exchange did not reach the source',20_000);
  assert.equal((await issueRow(f)).title,'Правка во время обмена');
});

test('a Taskcup edit does not cut short the wait a failing source asked for',async t=>{
  const f=await twoWay(t);
  f.source.mode='offline';
  await f.wake();
  await until(async()=>{
    const pass=await f.passRow();
    return pass?.last_problem==='retry' && !pass.lease && pass.remaining>30?pass:undefined;
  },'the source failure did not delay the pass',15_000);
  const reads=f.source.reads.length,calls=f.source.calls.length;
  await patch(f,'/issues/SHOP-1',{title:'Пока источник недоступен'});
  await pause(4000);
  assert.equal(f.source.reads.length,reads,'the edit did not reach the source before Retry-After');
  assert.equal(f.source.calls.length,calls);
  assert.ok((await f.passRow())!.remaining>30);
});

test('one issue the source keeps failing does not hold back writes of the others',async t=>{
  const f=await twoWay(t,2);
  const broken=sourceIssue(1).id;
  f.source.failRead=id=>id===broken?new SourceFailure('retry'):undefined;
  await patch(f,'/issues/SHOP-1',{title:'Первая правка'});
  await pause(100);
  await patch(f,'/issues/SHOP-2',{title:'Вторая правка'});
  await until(()=>f.source.patches.find(p=>p.title==='Вторая правка'),'a failing issue held back the next write',20_000);
  const failing=await until(async()=>{
    const row=await issueRow(f);
    return row.failures>=5 && (await problems(f)).some(p=>p.reason==='writeback-failed')?row:undefined;
  },'the failing issue was not reported',60_000);
  assert.equal(failing.title,'Первая правка');
  assert.equal(failing.parked,false,'the failing issue keeps its turn on a growing schedule');
});

test('a refused write keeps receiving source edits, is reported and is retried with a new credential',async t=>{
  const f=await twoWay(t);
  const id=sourceIssue(1).id;
  f.source.failWrite=()=>new SourceFailure('write-denied');
  await patch(f,'/issues/SHOP-1',{title:'Без права записи'});
  await until(async()=>(await problems(f)).some(p=>p.reason==='write-denied')||undefined,'the refused write was not reported',15_000);
  f.source.remote.set(id,{markdown:'Новое описание из источника',updated:new Date().toISOString()});
  f.source.changeItems=[f.source.issue(1)];
  await f.wake();
  const row=await until(async()=>{
    const current=await issueRow(f);
    return current.description==='Новое описание из источника'?current:undefined;
  },'a refused write froze source edits of the issue',20_000);
  assert.equal(row.title,'Без права записи','the Taskcup value stays');
  assert.equal(row.state,'field-conflict','the issue shows that it is out of step with its source');

  f.source.failWrite=()=>undefined;
  const sync=f.path.replace(/\/project-sync$/u,'/sync');
  const saved=await (await f.request(f.admin,sync)).json() as {configuration:{version:number}};
  assert.equal((await f.request(f.admin,sync,'PUT',{version:saved.configuration.version,enabled:false,actorId:null,syncComments:true,syncAttachments:true,
    syncWorklogs:true,statuses:[],credential:github.credential})).status,200);
  await f.wake();
  await until(()=>f.source.patches.find(p=>p.title==='Без права записи'),'the refused write was not retried with the new credential',20_000);
  await until(async()=>(await issueRow(f)).state==='synced'||undefined,'the issue did not return to sync',15_000);
});

test('a rescanned source does not re-read issues with a Taskcup edit it cannot receive',async t=>{
  const source=new WritingSource(2);
  source.capabilities={...source.capabilities,changes:'rescan'};
  const f=await passFixture(t,source,github);
  await f.start();
  await f.idle();
  await f.control('enable-writeback');
  await patch(f,'/issues/SHOP-1',{labels:['склад']});
  await until(async()=>{
    const row=await issueRow(f);
    return row.state==='field-conflict' && row.parked||undefined;
  },'the local-only edit was not set aside',15_000);
  const reads=source.reads.length;
  for (let round=0;round<2;round++) {
    const scans=source.calls.filter(call=>call.operation==='issues' && call.cursor===null).length;
    await f.wake();
    await until(async()=>{
      const pass=await f.passRow();
      return source.calls.filter(call=>call.operation==='issues' && call.cursor===null).length>scans && pass?.phase==='changes' && !pass.lease
        && pass.remaining>10?pass:undefined;
    },'the board was not rescanned',20_000);
  }
  assert.equal(source.reads.length,reads,'an unchanged card is not read again on every rescan');
});

class HidingSource extends PassSource {
  override capabilities:ProjectSource['capabilities']={changes:'rescan',webhooks:false,writeBack:false};
  hidden=new Set<string>();
  override async issues(project:SourceProject,cursor:SourceCheckpoint) {
    const page=await super.issues(project,cursor);
    return {...page,items:page.items.filter(item=>!this.hidden.has(item.id))};
  }
  async readIssue(_project:SourceProject,issue:SourceIssueIdentity) {
    if (this.hidden.has(issue.id)) throw new SourceFailure('unavailable');
    return this.issue(Number(issue.key.split('-')[1]));
  }
}

test('issues missing from a rescan are confirmed right away rather than on the next scheduled turn',async t=>{
  const f=await passFixture(t,new HidingSource(3),github);
  await f.start();
  await f.idle();
  f.source.hidden.add(sourceIssue(3).id);
  const started=performance.now();
  await f.wake();
  await until(async()=>(await issueRow(f,3)).state==='remote-unavailable'||undefined,'the missing issue was not confirmed',45_000);
  assert.ok(performance.now()-started<15_000,'the missing issue waited '+Math.round(performance.now()-started)+' ms');
});

test('allowing Jira writes through pair synchronization does not contact Jira',async t=>{
  const f=await passFixture(t,new PassSource(1));
  await f.start();
  await f.idle();
  const connect=ProjectSources.prototype.connect as unknown as Mock<ProjectSources['connect']>;
  const calls=connect.mock.callCount();
  connect.mock.mockImplementation(async()=>{throw new SourceFailure('retry');});
  const refused=await f.request(f.admin,f.path+'/control','POST',{...f.selection,operation:'enable-writeback'});
  assert.equal(refused.status,409);
  assert.equal((await refused.json()).error.code,'PROJECT_WRITEBACK_SETUP','pair synchronization decides whether Jira accepts writes');
  assert.equal(connect.mock.callCount(),calls);
});
