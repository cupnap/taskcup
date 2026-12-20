import assert from 'node:assert/strict';
import {test} from 'node:test';
import {text as readText} from 'node:stream/consumers';
import {documentReferences,type RichDocument} from '@taskcup/shared';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {available,connectedSite,directSource,project,reports,transferProject} from './fixtures/azure-devops-transfer';
import {attachmentId,azureProject,created,jamal,otherProject} from './fixtures/project-source-azure-devops';

// The editor uploads a pasted picture as an attachment and puts its address into the text; the work item gets no AttachedFile relation.
const docs='https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/attachments/create';
const pasted='7b0d8f52-3c1e-4f7a-9d24-5e6f708192a3',discussed='9c1e2f63-4d2f-4a8b-8e35-6f708192a3b4',
  foreign='ad2f3074-5e30-4b9c-9f46-708192a3b4c5',missing='be304185-6f41-4cad-a057-8192a3b4c5d6';
const image=(base:string,id:string,name:string|null,projectId:string|null=azureProject.id)=>'<img src="'+base+(projectId?'/'+projectId:'')+
  '/_apis/wit/attachments/'+id+(name===null?'':'?fileName='+encodeURIComponent(name))+'" alt="Image">';
type Fixture=Awaited<ReturnType<typeof directSource>> | Awaited<ReturnType<typeof connectedSite>>;

function paste({state,base}:Pick<Fixture,'state'|'base'>) {
  state.files.set(pasted,Buffer.from('rack plan')).set(discussed,Buffer.from('shelf photo')).set(foreign,Buffer.from('secret'));
  const item=state.items.find(row=>row.id===102)!;
  item.fields['System.Description']='<div>План '+image(base,pasted,'Схема стеллажа.png')+image(base,foreign,'чужой.png',otherProject.id)+image(base,missing,'stolen.png')+'</div>';
  state.comments.push({...state.comments[0]!,commentId:46,text:'<p>Фото '+image(base,discussed,null,null)+image(base,pasted,'Схема стеллажа.png')+'</p>',createdDate:'2025-01-19T09:00:00Z'});
  return item;
}

const mediaIds=(document:RichDocument|undefined)=>documentReferences(document!).mediaIds;

test(docs+' reads the pictures of a description and of comments as files of the work item',async t=>{
  const fixture=await directSource(t);
  const {source,state}=fixture;
  const item=paste(fixture);
  const issue={id:'102',key:'FF-102'},context={projectKey:project.key};
  const read=async()=>{
    const first=await source.details(project,issue,'attachment',null,context);
    assert.deepEqual(first.items.map(row=>row.id),[attachmentId,pasted],'the pictures of the description come before the comments are read');
    const second=await source.details(project,issue,'attachment',first.next,context);
    return {items:[...first.items,...second.items],problems:[...first.problems??[],...second.problems??[]],next:second.next};
  };
  const files=await read();
  assert.deepEqual(files.items.map(row=>row.kind==='attachment' && [row.id,row.name,row.size,row.mediaType,row.created,row.author?.id??null]),[
    [attachmentId,'waybill.txt',5,'text/plain',created,null],
    [pasted,'Схема стеллажа.png',9,'image/png',created,null],
    [discussed,discussed,11,'application/octet-stream','2025-01-19T09:00:00Z',jamal.id]]);
  assert.deepEqual(files.problems,[{id:missing,reason:'unavailable'}],'a picture the source does not give is reported');
  assert.equal(files.next,null);
  const references:string[]=[];
  for (const [id,text] of [[pasted,'rack plan'],[discussed,'shelf photo']] as const)
    assert.equal(await readText(await source.attachment(project,issue,id,1024,reference=>references.push(reference))),text);
  assert.deepEqual(references,[pasted,discussed]);
  await assert.rejects(source.attachment(project,issue,foreign,1024),(error:unknown)=>error instanceof SourceFailure && error.reason==='unavailable',
    'a picture of another project is not read through this one');

  state.streamed=true;
  const measured=await read();
  assert.deepEqual(measured.items,files.items,'a reply without Content-Length is measured');

  item.relations=[];
  item.fields['System.CommentCount']=0;
  const [plain]=await source.readIssues!(project,[issue],context)??[];
  assert.ok(available(plain).attachments>0,'pictures alone make the transfer read files');
});

test(docs+' keeps a picture in a description written back from Taskcup',async t=>{
  const fixture=await directSource(t);
  paste(fixture);
  const {source,state}=fixture;
  const issue={id:'102',key:'FF-102'},local='0f8fad5b-d9cb-469f-a165-70867728950e';
  const context={projectKey:project.key,attachmentReferences:async()=>new Map([['102',[{file:pasted,reference:pasted,localId:local}]]])};
  const read=async()=>available((await source.readIssues!(project,[issue],context)??[])[0]).description.document;
  const document=await read();
  assert.deepEqual(mediaIds(document),[local]);
  const comments=await source.details(project,issue,'comment',null,context);
  assert.deepEqual(mediaIds(comments.items.flatMap(row=>row.kind==='comment' && row.id==='46'?[row.body.document]:[])[0]),[local]);
  await source.writeBack!(project,issue,{description:{document:document!,files:new Map([[local,{remoteId:pasted,reference:pasted,name:'Схема стеллажа.png',mediaType:'image/png'}]])}});
  assert.match(String(state.patches.at(-1)?.operations.at(-1)?.value),new RegExp('<img src="[^"]+/_apis/wit/attachments/'+pasted+'\\?fileName=','u'));
  assert.deepEqual(mediaIds(await read()),[local],'the written picture is the same file');
});

test(docs+' reads many pictures page by page',async t=>{
  const fixture=await directSource(t);
  const {source,state,base}=fixture;
  const ids=Array.from({length:45},(_,index)=>'c0ffee00-0000-4000-8000-'+String(index).padStart(12,'0'));
  for (const id of ids) state.files.set(id,Buffer.from(id));
  state.items.find(row=>row.id===102)!.fields['System.Description']=ids.map(id=>image(base,id,id+'.png')).join('');
  const found:string[]=[];
  let cursor:string|null=null;
  do {
    const page=await source.details(project,{id:'102',key:'FF-102'},'attachment',cursor,{projectKey:project.key});
    assert.ok(page.items.length<=21,'a page stays within the time of one worker call');
    found.push(...page.items.map(item=>item.id));
    cursor=page.next;
  } while (cursor!==null);
  assert.deepEqual(found,[attachmentId,...ids]);
});

test('Azure DevOps transfers pasted pictures into the description and the comments that show them',async t=>{
  const f=await connectedSite(t);
  paste(f);
  const pass=await transferProject(f,{files:true});
  assert.equal(pass.preview.counts.attachments,3);
  const {rows:files}=await f.db.pool.query<{remote:string;local:string}>(`SELECT r.remote_id AS remote,r.local_id AS local FROM peer_sync_items r
    JOIN peer_sync_bindings b ON b.id=r.binding_id WHERE b.site_id=$1 AND r.kind='attachment'`,[pass.site]);
  const local=new Map(files.map(row=>[row.remote,row.local]));
  assert.deepEqual([...local.keys()].sort(),[attachmentId,discussed,pasted].sort());
  const {rows:[issue]}=await f.db.pool.query<{doc:RichDocument}>('SELECT description_doc AS doc FROM issues WHERE project_id=$1 AND number=102',[pass.project]);
  assert.deepEqual(mediaIds(issue!.doc),[local.get(pasted)]);
  const {rows:comments}=await f.db.pool.query<{doc:RichDocument}>(`SELECT c.body_doc AS doc FROM issue_comments c JOIN issues i ON i.id=c.issue_id
    WHERE i.project_id=$1 AND i.number=102 ORDER BY c.created_at`,[pass.project]);
  assert.deepEqual(mediaIds(comments.at(-1)!.doc),[local.get(discussed),local.get(pasted)]);
  assert.deepEqual((await reports(f,pass.site,'unavailable')).map(row=>row.id),[JSON.stringify(['102','attachment',missing])]);
});
