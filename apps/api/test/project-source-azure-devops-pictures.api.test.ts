import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {documentReferences,markdownToDocument} from '@taskcup/shared';
import {SourceFailure,type SourceAttachmentBatch} from '../src/modules/peer-sync/project-source';
import {available,directSource,project} from './fixtures/azure-devops-transfer';
import {jamal} from './fixtures/project-source-azure-devops';
import {described} from './fixtures/source-description';
import {lostMarkup} from '../src/modules/peer-sync/writeback-losses';

const markdownFields='https://devblogs.microsoft.com/devops/markdown-support-arrives-for-work-items/';
const issue={id:'102',key:'FF-102'},context={projectKey:project.key,merging:true as const};
const field='System.Description',photo='be304185-6f41-4cad-a057-8192a3b4c5d6',local='5f0e8a1c-2b3d-4e5f-8a9b-0c1d2e3f4a5b';

async function warehouse(t:Parameters<typeof directSource>[0]) {
  const f=await directSource(t);
  const item=f.state.items.find(row=>row.id===102)!;
  item.relations=[];
  item.fields['System.CommentCount']=0;
  f.state.comments.splice(0);
  const address=(id:string)=>f.base+'/'+project.id+'/_apis/wit/attachments/'+id+'?fileName=photo.png';
  const read=async(attachments?:Map<string,string>)=>available(await f.source.readIssue!(project,issue,{...context,...attachments && {attachments}}));
  return {...f,item,address,read};
}

for (const [name,format] of [['named',{[field]:'markdown'}],['numbered',{[field]:0}],['untold',undefined]] as const) {
  test(markdownFields+' transfers a picture of a Markdown description and writes the description back as Markdown: '+name+' format',async t=>{
    const f=await warehouse(t);
    if (format) f.item.multilineFieldsFormat=format;
    f.state.files.set(photo,Buffer.from('fixture photo'));
    f.item.fields[field]='**Inspection**\n\n![Inspection photo]('+f.address(photo)+' =400x)\n\nSee [the plan]('+f.address(photo)+')';
    const before=await f.read();
    assert.equal(before.attachments,1);
    assert.deepEqual(before.description.warnings,['unmapped-attachment']);
    const files=await f.source.details(project,issue,'attachment',null,context);
    assert.deepEqual(files.items.map(row=>[row.id,row.kind==='attachment' && row.name]),[[photo,'photo.png']]);

    const file={remoteId:photo,name:'photo.png',mediaType:'image/png',reference:photo};
    const held=await f.read(new Map([[photo,local]]));
    assert.deepEqual(documentReferences(held.description.document!).mediaIds,[local]);
    assert.deepEqual(held.description.warnings,[]);
    assert.equal(held.merge?.source.markup,'markdown');
    assert.deepEqual(lostMarkup(held.merge!.source,{document:held.description.document!,files:new Map([[local,file]])}),[]);

    const document=markdownToDocument('**Retest**\n\n![Inspection photo](/api/issues/FF-1/attachments/'+local+')');
    await f.source.writeBack!(project,issue,{description:{document,files:new Map([[local,file]])}},String(f.item.rev));
    assert.deepEqual(f.state.patches.at(-1)!.operations.slice(1),[
      {op:'add',path:'/fields/'+field,value:'**Retest**\n\n![Inspection photo]('+f.base+'/_apis/wit/attachments/'+photo+'?fileName=photo.png)'},
      {op:'add',path:'/multilineFieldsFormat/'+field,value:'Markdown'}]);
    assert.deepEqual(documentReferences((await f.read(new Map([[photo,local]]))).description.document!).mediaIds,[local],'the picture reads back');
  });
}

test(markdownFields+' keeps an HTML description in HTML',async t=>{
  const f=await warehouse(t);
  f.item.multilineFieldsFormat={[field]:'html'};
  f.item.fields[field]='<p>Inspection</p>';
  assert.equal((await f.read()).merge?.source.markup,'html');
  await f.source.writeBack!(project,issue,{description:described('**Retest**')});
  assert.deepEqual(f.state.patches.at(-1)!.operations.slice(1),[{op:'add',path:'/fields/'+field,value:'<p><strong>Retest</strong></p>'}]);
});

test('Azure DevOps reads the pictures of a long discussion a few pages at a time and resumes where the limit stopped it',async t=>{
  const ids=Array.from({length:12},()=>randomUUID());
  const f=await warehouse(t);
  f.item.fields[field]='<p>Inspection</p>';
  const picture=(id:string)=>'<p><img src="'+f.address(id)+'"></p>';
  const comments=[...ids.map(picture),picture(ids[0]!)];
  f.item.fields['System.CommentCount']=comments.length;
  f.state.comments.push(...comments.map((text,index)=>({workItemId:102,commentId:100+index,version:1,text,createdBy:jamal,
    createdDate:new Date(Date.parse('2025-01-18T09:00:00Z')+index*60_000).toISOString(),modifiedBy:jamal,modifiedDate:'2025-01-19T09:00:00Z',isDeleted:false,url:''})));
  f.state.commentsPerPage=1;
  for (const id of ids) f.state.files.set(id,Buffer.from('photo '+id));
  const found:{id:string;created:string}[]=[];
  let cursor:string|null=null,turns=0;
  do {
    assert.ok(++turns<20,'the discussion does not end');
    // The server answers 7 requests, then 429 until the caller comes back.
    f.state.budget=7;
    const page=await f.source.details(project,issue,'attachment',cursor,context);
    assert.ok(page.next===null || page.next!==cursor);
    found.push(...page.items);
    cursor=page.next;
  } while (cursor!==null);
  assert.deepEqual(found.map(row=>row.id),ids,'each picture once, in the order of the discussion');
  assert.equal(found[0]!.created,'2025-01-18T09:00:00.000Z');
  f.state.budget=1;
  const {next}=await f.source.details(project,issue,'attachment',null,context);
  assert.ok(next,'the pictures of the description were read');
  f.state.budget=1;
  await assert.rejects(f.source.details(project,issue,'attachment',next,context),error=>error instanceof SourceFailure && error.reason==='retry','nothing was read');
  f.state.budget=undefined;
  await assert.rejects(f.source.details(project,issue,'attachment','photo',context),error=>error instanceof SourceFailure && error.reason==='invalid-cursor');
});

for (const [name,shown,text] of [
  ['an example inside code','none','Copy `![Inspection photo](ADDRESS)` as it is.\n\n```\n![Inspection photo](ADDRESS)\n```'],
  ['a picture inside a link','one','[![Inspection photo](ADDRESS)](https://docs.example/inspection)'],
  ['a picture with its address below the text','one','![Inspection photo][scan] is new\n\n[scan]: ADDRESS'],
  ['a picture with a size','one','![Inspection photo](ADDRESS =400x)'],
  ['a picture written as HTML','one','<img src="ADDRESS">'],
  ['an HTML example inside code','none','Write `<img src="ADDRESS">` here.'],
] as const) test(markdownFields+' finds the pictures of a Markdown text the way it is shown: '+name,async t=>{
  const f=await warehouse(t);
  f.item.multilineFieldsFormat={[field]:'markdown'};
  f.state.files.set(photo,Buffer.from('fixture photo'));
  f.item.fields[field]=text.replaceAll('ADDRESS',f.address(photo));
  const expected=shown==='one'?[photo]:[];
  assert.equal((await f.read()).attachments,expected.length);
  assert.deepEqual((await f.source.details(project,issue,'attachment',null,context)).items.map(row=>row.id),expected);
  const {description}=await f.read(new Map([[photo,local]]));
  if (!text.includes('<img') && shown==='one') assert.deepEqual(documentReferences(description.document!).mediaIds,[local],'the picture is shown');
  if (shown==='none') assert.match(description.text,new RegExp(photo),'the example keeps its address');
});

test('Azure DevOps downloads a picture from a late page of a discussion without reading the discussion again',async t=>{
  const f=await warehouse(t);
  f.item.fields[field]='<p>Inspection</p>';
  const texts=[...Array.from({length:11},(_,index)=>'<p>Shelf '+index+'</p>'),'<p><img src="'+f.address(photo)+'"></p>'];
  f.item.fields['System.CommentCount']=texts.length;
  f.state.comments.push(...texts.map((text,index)=>({workItemId:102,commentId:100+index,version:1,text,createdBy:jamal,
    createdDate:new Date(Date.parse('2025-01-18T09:00:00Z')+index*60_000).toISOString(),modifiedBy:jamal,modifiedDate:'2025-01-19T09:00:00Z',isDeleted:false,url:''})));
  f.state.commentsPerPage=1;
  f.state.files.set(photo,Buffer.from('fixture photo'));
  const found:string[]=[];
  let cursor:string|null=null,files:SourceAttachmentBatch|undefined;
  do {
    f.state.budget=7;
    const page=await f.source.details(project,issue,'attachment',cursor,context);
    files=page.attachmentBatch;
    found.push(...page.items.map(row=>row.id));
    cursor=page.next;
  } while (cursor!==null);
  assert.deepEqual(found,[photo]);
  f.state.budget=7;
  const chunks:Buffer[]=[];
  for await (const chunk of await files!.read(photo,1000)) chunks.push(chunk as Buffer);
  assert.equal(Buffer.concat(chunks).toString(),'fixture photo');
  await files!.verify();
  assert.equal(f.state.budget,4,'the file, the work item and the page that shows the picture');
  // The picture may leave its comment meanwhile.
  f.state.budget=undefined;
  f.state.comments.at(-1)!.text='<p>Removed</p>';
  await assert.rejects(files!.verify(),error=>error instanceof SourceFailure && error.reason==='unavailable');
});

test('Azure DevOps keeps a file a Markdown comment still shows',async t=>{
  const f=await warehouse(t);
  f.item.fields[field]='<p>Inspection</p>';
  f.item.fields['System.CommentCount']=1;
  const comment={workItemId:102,commentId:46,version:1,text:'Shelf 4: ![photo]('+f.address(photo)+')',
    renderedText:'<p>Shelf 4: <img src="'+f.address(photo)+'" alt="photo"></p>',createdBy:jamal,createdDate:'2025-01-18T09:00:00Z',
    modifiedBy:jamal,modifiedDate:'2025-01-18T09:00:00Z',isDeleted:false,url:''};
  f.state.comments.push(comment);
  f.state.files.set(photo,Buffer.from('fixture photo'));
  const shown=await f.source.shownFiles!(project,issue,null);
  assert.deepEqual(shown.ids,[photo]);
  const gone=await f.source.goneFiles!(project,issue,shown.page,[{id:photo,comments:['46']}]);
  assert.deepEqual([...gone],[[photo,false]],'the comment shows the picture');
  comment.text='Shelf 4';
  comment.renderedText='<p>Shelf 4</p>';
  assert.deepEqual([...await f.source.goneFiles!(project,issue,shown.page,[{id:photo,comments:['46']}])],[[photo,true]]);
});
