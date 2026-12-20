import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {documentReferences,type RichDocument} from '@taskcup/shared';
import {fingerprints} from '../src/modules/peer-sync/field-merge';
import {projectLocalHash} from '../src/modules/peer-sync/project-direction';
import {linearText} from '../src/modules/peer-sync/providers/linear-text';
import type {SourceRenderContext} from '../src/modules/peer-sync/project-source';
import {SourceFailure,type ProjectSource,type SourceIssueIdentity,type SourcePatch,type SourceProject} from '../src/modules/peer-sync/project-source';
import {created,origin,passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {gate} from './fixtures/peer-sync-sites';
import {until} from './fixtures/webhooks';

const site={provider:'youtrack',name:'Warehouse',baseUrl:'https://warehouse.example',remoteProject:origin.id,
  credential:{kind:'token',token:'fixture'}};
const updated='2025-02-01T10:00:00.000Z';
const note=(id:string,text:string)=>({id,kind:'comment' as const,body:{text,warnings:[]},created,updated,author:null,restricted:false});
const time=(id:string,seconds:number)=>({...note(id,'Counting'),kind:'worklog' as const,started:created,seconds});
const file={id:'74-1',kind:'attachment' as const,name:'count.txt',mediaType:'text/plain',size:3,created,updated,author:null};

class DetailSource extends PassSource {
  override capabilities:ProjectSource['capabilities']={changes:'cursor',webhooks:false,writeBack:'source',writableFields:['title','description']};
  patches:SourcePatch[]=[];
  denied=false;
  title=sourceIssue(1).title;
  async readIssue(_project:SourceProject,issue:SourceIssueIdentity) {
    return this.issue(Number(issue.key.split('-')[1]));
  }
  async writeBack(_project:SourceProject,_issue:SourceIssueIdentity,patch:SourcePatch) {
    if (this.denied) throw new SourceFailure('write-denied');
    this.patches.push(patch);
    if (patch.title) this.title=patch.title;
  }
}

async function start(t:TestContext,source=new DetailSource(1),both=true) {
  const f=await passFixture(t,source,site);
  await f.db.pool.query('UPDATE worklog_settings SET enabled=true WHERE singleton');
  await f.start();
  await f.idle();
  if (both) {await f.control('enable-writeback');await f.idle();}
  return f;
}

for (const mode of ['inbound','both-source','both-pairs']) test(mode+' detail matrix across synced, pending, refused and archived issues',async t=>{
  // Each state has one issue with existing receipts and one receiving its very first details.
  const source=new DetailSource(8,8);
  if (mode==='both-pairs') source.capabilities.writeBack='pairs';
  source.issue=n=>({...sourceIssue(n),comments:n%2?2:0,worklogs:n%2});
  source.detailsByKind={comment:[note('4-1','Draft'),note('4-2','Withdrawn')],worklog:[time('140-1',600)]};
  const f=await start(t,source,mode==='both-source');
  const {site_id:pass}=await f.idle();
  // Isolate the project reader from the separate Jira pair worker.
  if (mode==='both-pairs') await f.db.pool.query("UPDATE peer_project_passes SET direction='both' WHERE site_id=$1",[pass]);
  await f.db.pool.query(`UPDATE issues i SET title=CASE WHEN number BETWEEN 3 AND 6 THEN 'Local' ELSE title END,
    archived_at=CASE WHEN number>6 THEN now() END FROM peer_sync_bindings b WHERE b.site_id=$1 AND b.issue_id=i.id`,[pass]);
  await f.db.pool.query(`UPDATE peer_sync_bindings b SET state=CASE WHEN i.number IN (5,6) THEN 'field-conflict' ELSE 'synced' END,
    sync_ready_at=CASE WHEN i.number IN (3,4) THEN now()+interval '1 hour' ELSE 'infinity' END
    FROM issues i WHERE b.site_id=$1 AND i.id=b.issue_id`,[pass]);
  if (mode==='both-source') await f.db.pool.query(`WITH refused AS (UPDATE peer_sync_bindings b SET baseline=b.baseline||jsonb_build_object('held',
      jsonb_build_object('title',jsonb_build_object('local',$2::text,'remote',b.baseline#>'{remote,title}')))
      FROM issues i WHERE b.site_id=$1 AND i.id=b.issue_id AND i.number IN (5,6) RETURNING b.id,b.issue_id)
    UPDATE peer_project_issue_versions v SET local_hash=${projectLocalHash} FROM refused r JOIN issues i ON i.id=r.issue_id WHERE v.binding_id=r.id`,
  [pass,fingerprints({title:'Local'}).title]);
  source.detailsByKind={comment:[note('4-1','Revised'),note('4-3','New')],attachment:[file],worklog:[time('140-1',900),time('140-2',1200)]};
  source.changeItems=Array.from({length:8},(_,i)=>({...sourceIssue(i+1),comments:2,worklogs:2,attachments:1,updated}));
  const hidden=t.mock.method(sourceWithLookup(source),'hiddenDetailIds');
  await f.wake();
  await f.idle();
  const {rows}=await f.db.pool.query(`SELECT i.number,i.title,
    ARRAY(SELECT body FROM issue_comments WHERE issue_id=i.id AND visibility_kind='public' ORDER BY body) AS comments,
    ARRAY(SELECT name FROM issue_attachments WHERE issue_id=i.id) AS files,
    ARRAY(SELECT seconds FROM worklog_entries WHERE issue_id=i.id ORDER BY seconds) AS seconds
    FROM issues i JOIN peer_sync_bindings b ON b.issue_id=i.id WHERE b.site_id=$1 ORDER BY i.number`,[pass]);
  assert.deepEqual(rows,source.changeItems.map((_,i)=>{
    const number=i+1,archived=number>6,read=!archived && mode!=='both-pairs';
    return {number,title:number>=3 && !archived?'Local':sourceIssue(number).title,
      comments:read?['New','Revised']:number%2?archived?['Draft','Withdrawn']:['Draft']:[],
      files:read?[file.name]:[],seconds:read?[900,1200]:number%2?[600]:[]};
  }));
  assert.ok(hidden.mock.callCount()>0);
  assert.deepEqual(source.patches,[]);
});

function sourceWithLookup(source:DetailSource) {
  return Object.assign(source,{async hiddenDetailIds(_project:SourceProject,_issue:SourceIssueIdentity,_kind:string,ids:string[]) {
    return new Set(ids.filter(id=>id==='4-2'));
  }});
}

test('a refused title still receives the first comment, file and time without retrying the write',async t=>{
  const f=await start(t);
  f.source.denied=true;
  assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Local'})).status,200);
  await until(async()=>(await f.status())?.problems.find(p=>p.reason==='write-denied'),'missing refusal');
  await f.idle();
  f.source.denied=false;
  f.source.detailsByKind={comment:[note('4-3','New')],attachment:[file],worklog:[time('140-2',1200)]};
  f.source.changeItems=[{...sourceIssue(1),updated,comments:1,attachments:1,worklogs:1}];
  await f.wake();
  await f.idle();
  assert.deepEqual((await f.db.pool.query('SELECT kind FROM peer_sync_items ORDER BY kind')).rows.map(r=>r.kind),['attachment','comment','worklog']);
  assert.deepEqual(f.source.patches,[]);
  assert.equal((await f.rows())[0]?.title,'Local');
  const reads=f.source.calls.filter(c=>c.operation==='worklog').length;
  await f.wake();
  await f.idle();
  assert.equal(f.source.calls.filter(c=>c.operation==='worklog').length,reads,'overlapping windows skip identical details');
});

for (const operation of ['enable-writeback','disable-writeback','pause']) test(operation+' during a detail page resumes exactly once',async t=>{
  const f=await start(t,undefined,operation!=='enable-writeback');
  const release=gate();
  let waiting=false;
  t.after(release.resolve);
  f.source.before=async op=>{if (op==='comment') {waiting=true;await release.promise;}};
  f.source.detailsByKind.comment=[note('4-1','New')];
  f.source.changeItems=[{...sourceIssue(1),updated,comments:1}];
  await f.wake();
  await until(async()=>waiting||undefined,'comment read did not start');
  await f.control(operation);
  release.resolve();
  if (operation==='pause') {
    assert.equal((await f.db.pool.query('SELECT FROM issue_comments')).rowCount,0);
    await f.control('resume');
  }
  await f.idle();
  assert.deepEqual((await f.db.pool.query('SELECT body FROM issue_comments')).rows,[{body:'New'}]);
});

test('a rate limit after writing a title resumes the comment without echoing the write',async t=>{
  const source=new DetailSource(1);
  source.issue=n=>({...sourceIssue(n),title:source.title,comments:source.patches.length,updated});
  const f=await start(t,source);
  source.detailsByKind.comment=[note('4-1','New')];
  source.before=async op=>{if (op==='comment') throw new SourceFailure('retry',60_000);};
  assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Ready'})).status,200);
  await until(async()=>((await f.passRow())?.remaining??0)>45||undefined,'retry delay not honored');
  source.before=async()=>{};
  await f.wake();
  await f.idle();
  assert.deepEqual((await f.db.pool.query('SELECT body FROM issue_comments')).rows,[{body:'New'}]);
  assert.deepEqual(source.patches,[{title:'Ready'}]);
});

test('withdrawal verifies missing comments and holds their files until approved during writeback',async t=>{
  const source=sourceWithLookup(new DetailSource(1));
  const f=await start(t,source);
  const hidden=t.mock.method(source,'hiddenDetailIds',async(...args:Parameters<typeof source.hiddenDetailIds>)=>{
    assert.equal((await f.db.pool.query("SELECT FROM peer_project_detail_pages WHERE kind='comment' AND withdrawing")).rowCount,1);
    return new Set(args[3]);
  });
  const snapshot=async()=>{
    await f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=now(),ready_at=now()');
    await f.idle();
  };
  source.issue=n=>({...sourceIssue(n),updated,comments:source.detailsByKind.comment!.length,attachments:1});
  source.detailsByKind.comment=[note('4-1','Draft'),note('4-2','Withdrawn')];
  source.detailsByKind.attachment=[{...file,publicCommentIds:['4-2']}];
  await snapshot();
  const copy=async()=>(await f.db.pool.query('SELECT id,issue_id,held_issue_id FROM issue_attachments')).rows[0];
  const initial=await copy();
  assert.ok(initial?.issue_id,'the public comment file must arrive');
  source.detailsByKind.comment=[{...note('4-1','Draft'),restricted:true}];
  source.detailsByKind.attachment=[{...file,publicCommentIds:[]}];
  await snapshot();
  assert.deepEqual(hidden.mock.calls[0]?.arguments[3],['4-2']);
  assert.equal((await f.db.pool.query("SELECT FROM issue_comments WHERE visibility_kind='public'")).rowCount,0);
  assert.deepEqual(await copy(),{id:initial.id,issue_id:null,held_issue_id:initial.issue_id});
  const reasons=(await f.status())!.problems.map(p=>p.reason);
  assert.ok(reasons.includes('unavailable') && reasons.includes('restricted-comment'));
  assert.equal((await f.request(f.admin,'/issues/SHOP-1/project-source-access/open-attachment','POST',{remoteId:file.id})).status,200);
  await f.idle();
  assert.deepEqual(await copy(),initial);
});

test('local details survive remote changes and a locally edited import reports a conflict',async t=>{
  const source=new DetailSource(1);
  source.withDetails=true;
  source.detailsByKind.comment=[note('4-1','Draft')];
  const f=await start(t,source);
  const path='/issues/SHOP-1';
  const imported=(await f.db.pool.query('SELECT id,body_version FROM issue_comments')).rows[0];
  assert.equal((await f.request(f.admin,path+'/comments/'+imported.id,'PATCH',{version:imported.body_version,body:'Reviewed'})).status,200);
  assert.equal((await f.request(f.admin,path+'/comments','POST',{body:'Local'})).status,201);
  assert.equal((await f.request(f.admin,path+'/worklogs','POST',{seconds:300,startedAt:updated,comment:'Local'})).status,201);
  const data=new FormData();
  data.set('file',new Blob(['local']),'local.txt');
  assert.equal((await fetch(f.base+path+'/attachments',{method:'POST',body:data,
    headers:{cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'}})).status,201);
  const read=async()=>(await f.db.pool.query(`SELECT
    ARRAY(SELECT body FROM issue_comments WHERE visibility_kind='public' ORDER BY body) AS comments,
    ARRAY(SELECT seconds FROM worklog_entries ORDER BY seconds) AS seconds,
    ARRAY(SELECT name FROM issue_attachments WHERE issue_id IS NOT NULL ORDER BY name) AS files`)).rows[0];
  const local=await read();
  source.detailsByKind={comment:[note('4-1','Remote'),note('4-3','New')],attachment:[file],worklog:[time('140-2',1200)]};
  source.changeItems=[{...sourceIssue(1),updated,comments:2,attachments:1,worklogs:1}];
  await f.wake();
  await f.idle();
  assert.deepEqual(await read(),{comments:['Local','New','Reviewed'],seconds:[300,1200],files:['count.txt','local.txt']});
  assert.equal((await f.db.pool.query("SELECT FROM peer_project_reports WHERE reason='conflict' AND remote_id=$1",
    [JSON.stringify([sourceIssue(1).id,'comment','4-1'])])).rowCount,1);
  source.detailsByKind={comment:[note('4-1','Remote')]};
  source.changeItems=[{...sourceIssue(1),updated,comments:1}];
  await f.wake();
  await f.idle();
  assert.deepEqual(await read(),local);
  assert.deepEqual(source.patches,[]);
});

test('a late Linear upload resolves the description without echoing it on a later title edit',async t=>{
  const url='https://uploads.linear.app/warehouse/9a2c41d7/2b6d10e9/count.txt';
  const markdown='[count.txt]('+url+')';
  class UploadSource extends DetailSource {
    render(local?:string) {
      return {...linearText(markdown,{projectKey:origin.key,baseUrl:'https://linear.app/warehouse',issueKey:'SHOP-1',
        isUpload:value=>value===url,files:local?new Map([[url,local]]):undefined}),pairText:markdown};
    }
    override issue=(n:number)=>({...sourceIssue(n),title:this.title,description:this.render(),attachments:1});
    override async readIssue(_project:SourceProject,issue:SourceIssueIdentity,context?:SourceRenderContext) {
      const files=await context?.attachmentReferences?.([issue.id]);
      return {...this.issue(1),description:this.render(files?.get(issue.id)?.[0]?.localId)};
    }
    override async attachment(_project?:SourceProject,_issue?:SourceIssueIdentity,_id?:string,_limit?:number,onReference?:(value:string)=>void) {
      onReference?.(url);
      return super.attachment();
    }
  }
  const source=new UploadSource(1);
  const f=await start(t,source);
  source.detailsByKind.attachment=[file];
  source.changeItems=[{...source.issue(1),updated}];
  await f.wake();
  await f.idle();
  const {rows:[row]}=await f.db.pool.query<{id:string;doc:RichDocument}>(`SELECT a.id,i.description_doc AS doc FROM issues i
    JOIN issue_attachments a ON a.issue_id=i.id`);
  assert.ok(row,'the referenced file must arrive');
  assert.ok(JSON.stringify(row.doc).includes(row.id) || documentReferences(row.doc).mediaIds.includes(row.id),'the document uses its local file');
  source.changeItems=[];
  assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Ready'})).status,200);
  await until(async()=>source.patches.length||undefined,'title was not written');
  await f.idle();
  assert.deepEqual(source.patches,[{title:'Ready'}]);
});

test('one-way Jira imports the first comment while protecting a local title',async t=>{
  const source=new PassSource(1);
  source.capabilities.writeBack='pairs';
  source.withDetails=true;
  const f=await passFixture(t,source);
  await f.start();
  await f.idle();
  assert.equal((await f.request(f.admin,'/issues/SHOP-1','PATCH',{title:'Local'})).status,200);
  source.detailsByKind.comment=[note('10012','Packed')];
  source.changeItems=[{...sourceIssue(1),comments:1,updated}];
  await f.wake();
  await f.idle();
  assert.deepEqual((await f.db.pool.query('SELECT body FROM issue_comments')).rows,[{body:'Packed'}]);
  assert.equal((await f.rows())[0]?.title,'Local');
});
