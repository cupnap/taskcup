import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncStatus} from '@taskcup/shared';
import {SourceFailure,type ProjectSource,type SourceIssueIdentity,type SourcePatch,type SourceProject} from '../src/modules/peer-sync/project-source';
import {githubBody} from '../src/modules/peer-sync/providers/github-writeback';
import {origin,passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

const github={provider:'github',name:'Repository',baseUrl:'https://api.github.example',remoteProject:origin.id,
  credential:{kind:'token',token:'fixture'} as object};

class WritingSource extends PassSource {
  override capabilities:ProjectSource['capabilities']={changes:'cursor',webhooks:false,writeBack:'source',writableFields:['title','description']};
  remote=new Map<string,{title?:string;markdown?:string;updated?:string}>();
  patches:SourcePatch[]=[];
  denied=false;
  gate:Promise<void>=Promise.resolve();
  override issue=(number:number)=>{
    const base=sourceIssue(number),state=this.remote.get(base.id)??{};
    const text=state.markdown??base.description.text;
    return {...base,title:state.title??base.title,updated:state.updated??base.updated,description:{text,warnings:[],pairText:text}};
  };
  async readIssue(_project:SourceProject,issue:SourceIssueIdentity) {
    await this.gate;
    return this.issue(Number(issue.key.split('-')[1]));
  }
  async checkWriteAccess() {
    if (this.denied) throw new SourceFailure('write-denied');
  }
  async writeBack(_project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch) {
    if (this.denied) throw new SourceFailure('write-denied');
    this.patches.push(patch);
    const state=this.remote.get(issue.id)??{};
    this.remote.set(issue.id,{...state,...patch.title!==undefined&&{title:patch.title},
      ...patch.description&&{markdown:githubBody(patch.description)},updated:new Date().toISOString()});
  }
}

async function twoWay(t:TestContext) {
  const f=await passFixture(t,new WritingSource(1),github);
  await f.start();
  await f.idle();
  const both=await f.control('enable-writeback');
  assert.equal(both.pass?.direction,'both');
  return f;
}
const title=async(f:Awaited<ReturnType<typeof twoWay>>)=>(await f.rows())[0]!.title;
const conflicts=async(f:Awaited<ReturnType<typeof twoWay>>)=>(await f.db.pool.query<{field:string;winner:string}>(`
  SELECT h.old_value#>>'{}' AS field,h.new_value#>>'{}' AS winner FROM issue_history h JOIN issues i ON i.id=h.issue_id
  WHERE i.project_id=$1 AND h.field='peerSync.conflict' ORDER BY h.created_at`,[(await f.status())!.projectId])).rows;

test('a Taskcup edit of a transferred project reaches a source that writes through its own connection',async t=>{
  const f=await twoWay(t);
  const {descriptionVersion}=await (await f.request(f.admin,'/issues/SHOP-1')).json() as {descriptionVersion:number};
  const edit=await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Отгрузка в пятницу',description:'Сверить **накладные** и пломбы',descriptionVersion});
  assert.equal(edit.status,200);
  const patch=await until(()=>f.source.patches.at(-1),'the local edit did not reach the source',15_000);
  assert.equal(patch.title,'Отгрузка в пятницу');
  assert.match(githubBody(patch.description!),/\*\*накладные\*\*/u,'the source receives Markdown, not the text Taskcup shows');
  await f.wake();
  await f.idle();
  assert.equal(await title(f),'Отгрузка в пятницу','the source copy of the written values does not replace them');
  assert.equal(f.source.patches.length,1,'an unchanged issue is not written again');
});

test('an edit on both sides is resolved by edit time and recorded as a pair conflict',async t=>{
  const f=await twoWay(t);
  const id=sourceIssue(1).id;
  f.source.remote.set(id,{title:'Правка в источнике',updated:new Date(Date.now()-60_000).toISOString()});
  assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Правка в Taskcup'})).status,200);
  await until(()=>f.source.patches.some(p=>p.title==='Правка в Taskcup')||undefined,'the later Taskcup edit did not win',15_000);
  assert.deepEqual(await until(async()=>(await conflicts(f)).length?conflicts(f):undefined,'the conflict was not recorded',15_000),
    [{field:'title',winner:'taskcup'}],'the source write is acknowledged together with the conflict record');

  let release=()=>{};
  f.source.gate=new Promise<void>(resolve=>{release=resolve;});
  t.after(()=>release());
  const writes=f.source.patches.length;
  assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Снова в Taskcup'})).status,200);
  await new Promise(resolve=>setTimeout(resolve,50));
  f.source.remote.set(id,{title:'Снова в источнике',updated:new Date().toISOString()});
  release();
  await until(async()=>await title(f)==='Снова в источнике'||undefined,'the later source edit did not win',15_000);
  assert.equal(f.source.patches.length,writes,'the losing Taskcup value is not written');
  assert.deepEqual((await conflicts(f)).at(-1),{field:'title',winner:'remote'});
});

test('a credential without write access is refused when enabling and reported when it is revoked later',async t=>{
  const f=await passFixture(t,new WritingSource(1),github);
  await f.start();
  await f.idle();
  f.source.denied=true;
  const refused=await f.request(f.admin,f.path+'/control','POST',{...f.selection,operation:'enable-writeback'});
  assert.equal(refused.status,409);
  assert.equal((await refused.json()).error.code,'PROJECT_WRITEBACK_PERMISSION');
  f.source.denied=false;
  await f.control('enable-writeback');
  f.source.denied=true;
  assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Без права записи'})).status,200);
  const status=await until(async()=>{
    const pass=await f.status() as ProjectSyncStatus['pass'];
    return pass?.problems.some(p=>p.reason==='write-denied')?pass:undefined;
  },'the refused write was not reported',15_000);
  assert.equal(status?.state,'running','reading from the source continues');
  assert.equal(await title(f),'Без права записи','the local value stays');
});

test('a source that cannot write keeps the one-way transfer',async t=>{
  const f=await passFixture(t,new PassSource(1),github);
  await f.start();
  await f.idle();
  const refused=await f.request(f.admin,f.path+'/control','POST',{...f.selection,operation:'enable-writeback'});
  assert.equal(refused.status,409);
  assert.equal((await refused.json()).error.code,'PROJECT_WRITEBACK_UNSUPPORTED');
});
