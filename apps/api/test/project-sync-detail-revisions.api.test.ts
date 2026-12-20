import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {documentReferences,type RichDocument} from '@taskcup/shared';
import {linearText} from '../src/modules/peer-sync/providers/linear-text';
import {SourceFailure,type SourcePatch,type SourceIssueIdentity,type SourceProject,type SourceRenderContext} from '../src/modules/peer-sync/project-source';
import {created,origin,passFixture,sourceIssue} from './fixtures/project-sync-pass';
import {github,WritingSource} from './fixtures/source-writeback';
import {until} from './fixtures/webhooks';

const later='2025-02-01T10:00:00.000Z';
const note=(id:string,text:string)=>({id,kind:'comment' as const,body:{text,warnings:[]},created,updated:created,author:null,restricted:false});
const time=(id:string,seconds:number)=>({...note(id,'Counting'),kind:'worklog' as const,started:created,seconds});
const file={id:'74-1',kind:'attachment' as const,name:'count.txt',mediaType:'text/plain',size:3,created,updated:created,author:null};
const yt={...github,provider:'youtrack'};
type Fixture=Awaited<ReturnType<typeof passFixture<WritingSource>>>;
const bodies=async(f:Fixture)=>(await f.db.pool.query("SELECT body FROM issue_comments WHERE visibility_kind='public' ORDER BY body")).rows.map(r=>r.body);
async function snapshot(f:Fixture) {
  await f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=now(),ready_at=now()');
  await f.idle();
}

const url='https://uploads.linear.app/warehouse/9a2c41d7/2b6d10e9/count.txt';
const markdown='[count.txt]('+url+')';
class UploadSource extends WritingSource {
  title=sourceIssue(1).title;
  constructor(readonly markdown:string) {super(1);}
  comments=0;files=0;stamp=created;
  render(local?:string) {
    return {...linearText(this.markdown,{projectKey:origin.key,baseUrl:'https://linear.app/warehouse',issueKey:'SHOP-1',
      isUpload:(value:string)=>value===url,files:local?new Map([[url,local]]):undefined}),pairText:this.markdown};
  }
  override issue=(n:number):ReturnType<typeof sourceIssue>=>({...sourceIssue(n),title:this.title,description:this.render(),attachments:this.files,comments:this.comments,updated:this.stamp});
  override async readIssue(_p:SourceProject,issue:SourceIssueIdentity,context?:SourceRenderContext):Promise<ReturnType<typeof sourceIssue>> {
    const files=await context?.attachmentReferences?.([issue.id]);
    return {...this.issue(1),description:this.render(files?.get(issue.id)?.[0]?.localId)};
  }
  override async writeBack(_p:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch) {
    const failure=this.failWrite(issue.id,patch);
    if (failure) throw failure;
    this.patches.push({...patch,id:issue.id});
    if (patch.title) this.title=patch.title;
  }
  override async attachment(_p?:SourceProject,_i?:SourceIssueIdentity,_id?:string,_l?:number,onReference?:(v:string)=>void) {
    onReference?.(url);
    return super.attachment();
  }
}
async function resolved(f:Fixture) {
  const {rows:[row]}=await f.db.pool.query<{id:string;doc:RichDocument}>(`SELECT a.id,i.description_doc AS doc FROM issues i JOIN issue_attachments a ON a.issue_id=i.id`);
  assert.ok(row,'the file must arrive');
  return JSON.stringify(row.doc).includes(row.id) || documentReferences(row.doc).mediaIds.includes(row.id);
}
async function uploading(t:TestContext,shown=markdown) {
  const source=new UploadSource(shown);
  const f=await passFixture(t,source,{...github,provider:'linear',baseUrl:'https://linear.app/warehouse'});
  await f.start();
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  return {...f,source};
}
const arrive=(source:UploadSource)=>{
  source.files=1;source.comments=1;source.stamp=later;
  source.detailsByKind={attachment:[file],comment:[note('4-1','Packed')]};
  source.changeItems=[source.issue(1)];
};

for (const edit of [false,true]) test('a file link in the description resolves'+(edit?' when a title edit lands between the file and the refresh':' (control)'),async t=>{
  const f=await uploading(t),source=f.source;
  let edited=false;
  source.before=async op=>{
    if (op!=='comment' || edited || !edit) return;
    edited=true;
    assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Ready'})).status,200);
  };
  arrive(source);
  await f.wake();
  await f.idle();
  if (edit) {
    await until(async()=>source.patches.length||undefined,'title not written');
    source.changeItems=[];
    await f.idle();
  }
  await snapshot(f);
  await snapshot(f);
  assert.equal(await resolved(f),true);
  assert.ok(source.patches.every(p=>!p.description),'the rendered description must stay local');
});

for (const [name,shown] of [['link',markdown],['picture','!'+markdown]] as const) test('a file '+name+' resolves after a refused title is finally accepted',async t=>{
  const f=await uploading(t,shown),source=f.source;
  source.failWrite=()=>new SourceFailure('write-denied');
  assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Ready'})).status,200);
  await until(async()=>(await f.status())?.problems.find(p=>p.reason==='write-denied'),'missing refusal');
  await f.idle();
  arrive(source);
  await f.wake();
  await f.idle();
  assert.equal(await resolved(f),true,'a refused title leaves the unchanged description safe to render');
  const {rows:[row]}=await f.db.pool.query<{file:string;agreed:string[]}>(`SELECT a.id AS file,b.baseline->'files' AS agreed
    FROM issue_attachments a JOIN peer_sync_bindings b ON b.issue_id=a.issue_id`);
  assert.deepEqual(row!.agreed,[row!.file],'the file '+name+' counts as shown, so taking it out of the description is an edit');
  source.failWrite=()=>undefined;
  source.changeItems=[];
  assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Ready now'})).status,200);
  await until(async()=>source.patches.length||undefined,'title not written');
  await f.idle();
  await snapshot(f);
  await snapshot(f);
  assert.equal(await resolved(f),true);
  assert.ok(source.patches.every(p=>!p.description),'the rendered description must stay local');
});

for (const kind of ['comment','worklog'] as const) for (const edit of [false,true]) test('a source edit of a '+kind+' during its long reading '+(edit?'with a title writeback between the pages':'(control, no writeback)')+' is not lost',async t=>{
  const source=new WritingSource(1),base=source.issue;
  let counts={comments:0,worklogs:0},stamp:string|undefined;
  source.issue=n=>{const item=base(n);return {...item,...counts,...stamp&&item.updated<stamp&&{updated:stamp}};};
  const f=await passFixture(t,source,yt);
  await f.db.pool.query('UPDATE worklog_settings SET enabled=true WHERE singleton');
  await f.start();
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  counts={comments:kind==='comment'?4:0,worklogs:kind==='worklog'?4:0};stamp=later;
  const items=(first:number)=>kind==='comment'?[first,2,3,4].map((n,i)=>({...note(String(i+1),'Box '+n),...n===9&&{updated:later}}))
    :[first,2,3,4].map((n,i)=>({...time(String(i+1),n*100),...n===9&&{updated:later}}));
  source.detailsByKind={[kind]:items(1)};
  // The delta always shows the current state of the issue, as an API does.
  source.changes=async()=>({items:[source.issue(1)],next:null,watermark:'checkpoint-2'});
  let done=false,settledAtCursor=false;
  source.before=async(op,cursor)=>{
    if (op===kind && cursor==='2') settledAtCursor=source.patches.length>0;
    if (op!==kind || cursor!=='1' || done) return;
    done=true;
    // The first page has been saved. The source edits an item of that page while somebody renames the issue in Taskcup.
    source.detailsByKind={[kind]:items(9)};
    stamp='2025-03-01T10:00:00.000Z';
    if (edit) {
      assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Ready'})).status,200);
      await new Promise(r=>setTimeout(r,3000));
    }
  };
  await f.wake();
  await until(async()=>done||undefined,'pages not read');
  if (edit) await until(async()=>source.patches.length>=1||undefined,'title not written');
  await f.idle();
  assert.equal(settledAtCursor,edit,'the write must land between two pages');
  await f.wake();
  await f.idle();
  await snapshot(f);
  await snapshot(f);
  if (kind==='comment') assert.deepEqual(await bodies(f),['Box 2','Box 3','Box 4','Box 9']);
  else assert.deepEqual((await f.db.pool.query('SELECT seconds FROM worklog_entries ORDER BY seconds')).rows.map(r=>r.seconds),[200,300,400,900]);
});

test('a refused title still receives comments after the source renames the issue key',async t=>{
  const source=new WritingSource(1),base=source.issue;
  let key='SHOP-1',comments=0;
  source.issue=n=>({...base(n),key,comments,...comments&&{updated:later}});
  source.readIssue=async()=>source.issue(1);
  const f=await passFixture(t,source,yt);
  await f.start();
  await f.idle();
  await f.control('enable-writeback');
  await f.idle();
  source.failWrite=()=>new SourceFailure('write-denied');
  assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Local'})).status,200);
  await until(async()=>(await f.status())?.problems.find(p=>p.reason==='write-denied'),'missing refusal');
  await f.idle();
  key='SHOP-71';comments=1;
  source.detailsByKind.comment=[note('4-1','Packed')];
  source.changeItems=[source.issue(1)];
  await f.wake();
  await f.idle();
  await snapshot(f);
  await snapshot(f);
  assert.deepEqual(await bodies(f),['Packed']);
  assert.equal((await f.db.pool.query('SELECT remote_key FROM peer_sync_bindings')).rows[0].remote_key,key);
  assert.equal((await f.rows())[0]?.title,'Local');
});
