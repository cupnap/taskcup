import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {markdownToDocument,type ProjectSyncReportPage} from '@taskcup/shared';
import {SourceFailure,type SourceIssueIdentity,type SourcePatch,type SourceProject,type SourceReceipt,type WritableField} from '../src/modules/peer-sync/project-source';
import {sourceMarkdown,writeRefused,writtenText} from '../src/modules/peer-sync/providers/writeback-text';
import {sourceIssue} from './fixtures/project-sync-pass';
import {twoWay,WritingSource} from './fixtures/source-writeback';
import {until} from './fixtures/webhooks';

const {id}=sourceIssue(1);

// A source whose answer names the values it stored, with people editing the issue right after the write.
class AnsweringSource extends WritingSource {
  override capabilities={...new WritingSource().capabilities,writableFields:['title','description','dueDate'] as WritableField[]};
  due:Record<string,string>={date:'2026-12-20',published:'2027-03-03'};
  dueColumn='date';
  meanwhile?:()=>void;
  override issue=(number:number):ReturnType<typeof sourceIssue>=>{
    const base=sourceIssue(number),{title=base.title,markdown=base.description.text,updated=base.updated}=this.remote.get(base.id)??{};
    return {...base,title,updated,description:{text:markdown,warnings:[],pairText:markdown},dueDate:this.due[this.dueColumn]!,places:{dueDate:this.dueColumn}};
  };
  override async writeBack(project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch,revision?:string):Promise<SourceReceipt> {
    await super.writeBack(project,issue,patch,revision);
    if (patch.dueDate) this.due[this.dueColumn]=patch.dueDate;
    this.meanwhile?.();
    this.meanwhile=undefined;
    return {title:writtenText(patch.title),description:writtenText(patch.description && sourceMarkdown(patch.description))};
  }
  edit(change:{title?:string;markdown?:string}) {
    this.remote.set(id,{...this.remote.get(id),...change,updated:new Date().toISOString()});
  }
}

async function answering(t:TestContext) {
  const f=await twoWay(t,1,new AnsweringSource(1));
  const reports=async()=>(await (await f.request(f.admin,f.path+'/report?remoteProject='+f.selection.remoteProject)).json() as ProjectSyncReportPage).items;
  const report=async(reason:string)=>(await reports()).find(row=>row.reason===reason);
  const row=async()=>(await f.db.pool.query<{title:string;description:string;due:string}>(`SELECT title,description,due_date::text AS due
    FROM issues WHERE id=(SELECT issue_id FROM peer_sync_bindings WHERE remote_id=$1)`,[id])).rows[0]!;
  const refresh=async()=>{
    f.source.changeItems=[f.source.issue(1)];
    await f.wake();
    await f.idle();
    f.source.changeItems=[];
  };
  const written=async(edit:()=>Promise<unknown>)=>{
    const before=f.source.patches.length;
    await edit();
    await until(()=>f.source.patches.length>before||undefined,'the edit was not sent',20_000);
    await f.idle();
  };
  return {...f,row,report,refresh,written};
}

async function disputedTitle(t:TestContext) {
  const f=await answering(t);
  f.source.failWrite=(_,patch)=>patch.title?writeRefused('title:rejected'):undefined;
  await f.patch('/issues/SHOP-1',{title:'Dispatch cancelled'});
  await until(async()=>await f.reported()||undefined,'the refusal was not reported',20_000);
  await f.idle();
  f.source.failWrite=()=>undefined;
  f.source.edit({title:'Dispatch postponed'});
  await f.refresh();
  assert.deepEqual((await f.report('conflict'))?.sourceValues,{title:'Dispatch postponed'});
  return f;
}

test('a disputed title the source edits between a write and its confirmation stays disputed with the latest source title',async t=>{
  const f=await disputedTitle(t);
  f.source.meanwhile=()=>f.source.edit({title:'Dispatch in June',markdown:'Seals checked by the night crew'});
  await f.written(()=>f.describe('Check seals'));
  await f.refresh();
  const {title,description}=await f.row();
  assert.deepEqual([title,description],['Dispatch cancelled','Seals checked by the night crew']);
  assert.deepEqual((await f.report('conflict'))?.sourceValues,{title:'Dispatch in June'});
  assert.deepEqual(f.source.patches.map(patch=>Object.keys(patch).sort()),[['description','id']],'nothing of the disputed title is sent');
  assert.equal(f.source.issue(1).title,'Dispatch in June');
});

test('a refused title sent again gives way to a title written in the source before the confirmation',async t=>{
  const f=await answering(t);
  f.source.failWrite=(_,patch)=>patch.title?writeRefused('title:rejected'):undefined;
  await f.patch('/issues/SHOP-1',{title:'Dispatch cancelled'});
  await until(async()=>await f.reported()||undefined,'the refusal was not reported',20_000);
  await f.idle();
  f.source.failWrite=()=>undefined;
  f.source.meanwhile=()=>f.source.edit({title:'Dispatch in June'});
  await f.written(()=>f.patch('/issues/SHOP-1',{title:'Dispatch confirmed'}));
  await f.refresh();
  assert.deepEqual([(await f.row()).title,f.source.issue(1).title,f.source.patches.length],['Dispatch in June','Dispatch in June',1]);
  assert.deepEqual([await f.report('conflict'),await f.report('writeback-failed'),(await f.issueRow()).state],[undefined,undefined,'synced']);
});

for (const refused of [false,true]) test('a due date whose column changes between the write and its confirmation is kept back'+
  (refused?' along with a refused title':''),async t=>{
  const f=await answering(t);
  if (refused) f.source.failWrite=(_,patch)=>patch.title?writeRefused('title:rejected'):undefined;
  f.source.meanwhile=()=>{f.source.dueColumn='published';};
  await f.written(()=>f.patch('/issues/SHOP-1',{title:'Dispatch confirmed',dueDate:'2026-12-29'}));
  for (let round=0;round<2;round++) await f.refresh();
  assert.deepEqual([(await f.row()).title,(await f.row()).due],['Dispatch confirmed','2026-12-29'],'the edit is not lost');
  assert.deepEqual([f.source.due,f.source.patches.length],[{date:'2026-12-29',published:'2027-03-03'},1],'the new column keeps its date');
  assert.deepEqual((await f.report('held-edit'))?.warnings,['dueDate']);

  f.source.dueColumn='date';
  await f.refresh();
  assert.deepEqual([await f.report('held-edit'),(await f.row()).due,f.source.patches.length],[undefined,'2026-12-29',1],'its own column shows the date');
});

test('a description the source does not take stays in Taskcup when the source adds a file',async t=>{
  const f=await answering(t);
  await f.written(()=>f.describe('Count seals'));
  f.source.failWrite=(_,patch)=>patch.description?writeRefused('description:too-long:2001:2000'):undefined;
  await f.describe('Check seals');
  await until(async()=>await f.reported()||undefined,'the refusal was not reported',20_000);
  await f.idle();
  const {issue}=f.source,photo='5b0c6d6e-2f4a-4c39-9a7e-0d7c4b1e9a10';
  await f.db.pool.query(`INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview)
    SELECT $1,issue_id,$2,'seal.png','image/png',3,false FROM peer_sync_bindings WHERE remote_id=$3`,[photo,f.admin.id,id]);
  f.source.issue=number=>{
    const row=issue(number),{content}=markdownToDocument(row.description.text);
    return {...row,updated:new Date().toISOString(),description:{...row.description,pairText:row.description.text+'\n\n![]('+photo+')',
      document:{type:'doc',version:1,content:[...content,{type:'mediaSingle',content:[{type:'media',attrs:{type:'file',id:photo}}]}]}}};
  };
  for (let round=0;round<2;round++) await f.refresh();
  assert.equal((await f.row()).description,'Check seals');
  assert.deepEqual((await f.report('conflict'))?.warnings,['description']);
  assert.equal(f.source.patches.length,1,'nothing more is sent');
});

test('a title that gave way to the source and then got no answer to the next write is not disputed',async t=>{
  const f=await answering(t);
  let edited:Promise<unknown>|undefined;
  f.source.meanwhile=()=>{
    f.source.edit({title:'Dispatch in June'});
    edited=f.patch('/issues/SHOP-1',{title:'Dispatch confirmed'});
  };
  const write=f.source.writeBack.bind(f.source);
  let lost=0;
  f.source.writeBack=async(...request)=>{
    const answer=await write(...request);
    await edited;
    if (request[2].title==='Dispatch confirmed' && !lost++) throw new SourceFailure('retry',10);
    return answer;
  };
  await f.written(()=>f.patch('/issues/SHOP-1',{title:'Dispatch cancelled'}));
  await until(async()=>lost && f.source.issue(1).title===(await f.row()).title||undefined,'both sides did not agree',20_000);
  await f.idle();
  assert.deepEqual([(await f.row()).title,await f.report('conflict'),(await f.issueRow()).state],['Dispatch confirmed',undefined,'synced']);
});

test('the conflict report shows an address from the source without what gives access to it',async t=>{
  const f=await answering(t);
  f.source.failWrite=(_,patch)=>patch.description?writeRefused('description:rejected'):undefined;
  await f.describe('Check seals');
  await until(async()=>await f.reported()||undefined,'the refusal was not reported',20_000);
  await f.idle();
  // The text is cut at 500 characters, and the cut must not leave a part of the token.
  for (const before of ['Acts: ','Acts: '.padEnd(470,'x')+' ']) {
    f.source.edit({markdown:before+'https://files.example/acts.pdf?access_token=9f3b7c1d5e8a2046 by Friday'});
    await f.refresh();
    const shown=(await f.report('conflict'))?.sourceValues?.description;
    assert.ok(shown?.startsWith(before+'https://files.example/'),shown);
    assert.doesNotMatch(shown!,/access_token|9f3b/u);
  }
});

test('a title in the conflict report carries no login of an address',async t=>{
  const f=await disputedTitle(t);
  f.source.edit({title:'Acts at https://keeper:9f3b7c1d5e8a2046@files.example/acts.pdf'});
  await f.refresh();
  assert.deepEqual((await f.report('conflict'))?.sourceValues,{title:'Acts at https://files.example/acts.pdf'});
});
