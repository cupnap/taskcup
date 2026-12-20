import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import type {DocBlock,DocInline,DocMark,DocText,RichDocument} from '@taskcup/shared';
import {SourceFailure,type ProjectSource,type SourceIssueIdentity,type SourcePatch,type SourceProject} from '../src/modules/peer-sync/project-source';
import {writeRefused,writtenText} from '../src/modules/peer-sync/providers/writeback-text';
import {youtrackDescription} from '../src/modules/peer-sync/providers/youtrack-writeback';
import {writebackDescription} from '../src/modules/peer-sync/writeback-description';
import {passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

// A YouTrack site: its issue links have a documented address and its Markdown embeds an issue file by name.
const youtrack={provider:'youtrack',name:'Warehouse YouTrack',baseUrl:'https://youtrack.example',remoteProject:'417',
  credential:{kind:'token',token:'fixture'} as object};

class WritingSource extends PassSource {
  override capabilities:ProjectSource['capabilities']={changes:'cursor',webhooks:false,writeBack:'source',writableFields:['title','description']};
  remote=new Map<string,{title?:string;text?:string;updated?:string}>();
  patches:SourcePatch[]=[];
  refuse?:(patch:SourcePatch)=>SourceFailure|undefined;
  // A failure after the source took the write, such as a connection lost before its reply.
  after?:()=>SourceFailure|undefined;
  gone=false;
  override issue=(number:number)=>{
    const base=sourceIssue(number),state=this.remote.get(base.id)??{};
    const text=state.text??base.description.text;
    return {...base,title:state.title??base.title,updated:state.updated??base.updated,description:{text,warnings:[],pairText:text}};
  };
  async readIssue(_project:SourceProject,issue:SourceIssueIdentity) {
    if (this.gone) throw new SourceFailure('unavailable');
    return this.issue(Number(issue.key.split('-')[1]));
  }
  async checkWriteAccess() {}
  async writeBack(_project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch) {
    const refused=this.refuse?.(patch);
    if (refused) throw refused;
    this.patches.push(patch);
    const state=this.remote.get(issue.id)??{};
    const text=patch.description&&youtrackDescription(patch.description);
    this.remote.set(issue.id,{...state,...patch.title!==undefined&&{title:patch.title},...text!==undefined&&{text},updated:new Date().toISOString()});
    const lost=this.after?.();
    if (lost) throw lost;
    return {title:writtenText(patch.title),description:writtenText(text)};
  }
}

async function twoWay(t:TestContext) {
  const f=await passFixture(t,new WritingSource(2),youtrack);
  await f.start();
  await f.idle();
  assert.equal((await f.control('enable-writeback')).pass?.direction,'both');
  const written=<T>(check:(patches:SourcePatch[])=>T|undefined,message:string)=>until(async()=>check(f.source.patches),message,20_000);
  const {rows:[pass]}=await f.db.pool.query<{site:string}>('SELECT site_id AS site FROM peer_project_passes WHERE source_site_id=$1',[f.site.id]);
  const issueKey=(number:number)=>'SHOP-'+number;
  const binding=async(number:number)=>(await f.db.pool.query<{id:string;issue:string}>(`SELECT b.id,b.issue_id AS issue FROM peer_sync_bindings b
    JOIN issues i ON i.id=b.issue_id WHERE b.site_id=$1 AND i.number=$2`,[pass!.site,number])).rows[0]!;
  // The worker may store the source copy between reading the description version and the edit; the edit then retries.
  const edit=async(number:number,body:Record<string,unknown>)=>until(async()=>{
    const {descriptionVersion}=await (await f.request(f.admin,'/issues/'+issueKey(number))).json() as {descriptionVersion:number};
    const reply=await f.request(f.admin,'/issues/'+issueKey(number),'PATCH',{...body,...body.description!==undefined&&{descriptionVersion}});
    if (reply.status===409) return undefined;
    assert.equal(reply.status,200,await reply.clone().text());
    return true;
  },'the edit kept conflicting with the worker',20_000);
  const problems=async()=>(await f.db.pool.query<{reason:string;warnings:string[]|null}>(`SELECT reason,warning_codes AS warnings
    FROM peer_project_reports WHERE site_id=$1 ORDER BY reason`,[pass!.site])).rows;
  return {...f,siteId:pass!.site,written,issueKey,binding,edit,problems};
}

const paragraph=(...content:DocInline[]):DocBlock=>({type:'paragraph',content});
const text=(value:string,...marks:DocMark[]):DocText=>({type:'text',text:value,...marks.length&&{marks}});
const link=(href:string):DocMark=>({type:'link',attrs:{href}});

test('a rich Taskcup description reaches the source as a document with source addresses, and a link change alone is an edit',async t=>{
  const f=await twoWay(t);
  const {id:binding,issue}=await f.binding(1);
  const file=randomUUID();
  await f.db.pool.query(`INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview) VALUES($1,$2,$3,'scan.png','image/png',3,false)`,
    [file,issue,f.admin.id]);
  await f.db.pool.query(`INSERT INTO peer_sync_items(binding_id,kind,origin,local_id,remote_id,local_hash,remote_hash,document_reference)
    VALUES($1,'attachment','remote',$2,'2-17','h','h','scan.png')`,[binding,file]);
  const document=(spec:string):RichDocument=>({type:'doc',version:1,content:[
    paragraph(text('Сверить',{type:'strong'}),text(' накладные по '),text('спеке',link(spec)),text(' и '),text('второй поставке',link('/browse/'+f.issueKey(2))),
      text(', ответственный '),{type:'mention',attrs:{id:f.admin.id}}),
    {type:'codeBlock',attrs:{language:'typescript'},content:[text('const pallets = 12;')]},
    {type:'mediaSingle',content:[{type:'media',attrs:{type:'file',id:file,alt:'скан'}}]},
  ]});
  await f.edit(1,{description:document('https://docs.example/spec')});
  const first=await f.written(patches=>patches.find(patch=>patch.description),'the edited description did not reach the source');
  const markdown=youtrackDescription(first.description!);
  for (const pattern of [/\*\*Сверить\*\*/u,/\[спеке\]\(https:\/\/docs\.example\/spec\)/u,/\[второй поставке\]\(https:\/\/youtrack\.example\/issue\/SHOP-2\)/u,
    /^```typescript$/mu,/!\[скан\]\(scan\.png\)/u]) assert.match(markdown,pattern);
  const {rows:[admin]}=await f.db.pool.query<{name:string}>('SELECT name FROM users WHERE id=$1',[f.admin.id]);
  assert.match(markdown,new RegExp('ответственный '+admin!.name.replace(/[.*+?^${}()|[\]\\]/gu,'\\$&'),'u'),'a mention arrives as the name and pings nobody');
  assert.doesNotMatch(markdown,/\/api\/|\/browse\/|@\[/u,'no Taskcup address reaches the source');

  const kept=await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{document:RichDocument}>('SELECT description_doc AS document FROM issues WHERE id=$1',[issue]);
    return JSON.stringify(row?.document).includes('"mention"')?row:undefined;
  },'the written description was replaced by its source copy',20_000);
  assert.ok(kept.document.content.some(block=>block.type==='mediaSingle'),'Taskcup keeps its document after the write');
  const sent=f.source.patches.length;
  await f.edit(1,{description:document('https://docs.example/spec-v2')});
  const second=await f.written(patches=>patches.length>sent?patches.at(-1):undefined,'a change of a link address alone did not reach the source');
  assert.match(youtrackDescription(second.description!),/\[спеке\]\(https:\/\/docs\.example\/spec-v2\)/u);
});

test('a field the source refuses keeps its cause in the report while the other fields are written',async t=>{
  const f=await twoWay(t);
  f.source.refuse=patch=>patch.description?writeRefused('description:frame-changed'):undefined;
  await f.edit(1,{title:'Отгрузка в пятницу',description:'Сверить **пломбы**'});
  const patch=await f.written(patches=>patches.find(row=>row.title==='Отгрузка в пятницу'),'the accepted title was not written');
  assert.equal(patch.description,undefined);
  assert.deepEqual(await until(async()=>(await f.problems()).find(row=>row.reason==='writeback-failed'),'the refusal was not reported',20_000),
    {reason:'writeback-failed',warnings:['description:frame-changed']});
  const {rows:[local]}=await f.db.pool.query<{description:string}>('SELECT description FROM issues WHERE id=$1',[(await f.binding(1)).issue]);
  assert.equal(local!.description,'Сверить пломбы','the refused description stays as Taskcup has it');
  const {id}=await f.binding(1);
  await until(async()=>(await f.db.pool.query("SELECT FROM peer_sync_bindings WHERE id=$1 AND state='field-conflict'",[id])).rowCount||undefined,
    'the issue does not show that a field is out of step with its source, as after a refused write',20_000);
});

test('a write refused by the source names the cause, and an issue deleted in the source is marked unavailable',async t=>{
  const f=await twoWay(t);
  f.source.refuse=()=>new SourceFailure('invalid-response',undefined,'http-422');
  await f.edit(1,{title:'Слишком длинный заголовок'});
  assert.deepEqual(await until(async()=>(await f.problems()).find(row=>row.reason==='writeback-failed'),'the refused write was not reported',20_000),{reason:'writeback-failed',warnings:['http-422']});

  f.source.refuse=()=>{
    f.source.gone=true;
    return new SourceFailure('unavailable');
  };
  await f.edit(2,{title:'Удалена в источнике'});
  const {id}=await f.binding(2);
  await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{state:string}>('SELECT state FROM peer_sync_bindings WHERE id=$1',[id]);
    return row?.state==='remote-unavailable'||undefined;
  },'an issue the source no longer has was not marked unavailable',20_000);
  assert.ok(!(await f.problems()).some(row=>row.reason==='writeback-failed' && row.warnings?.includes('unavailable')));
});

const linked=(...links:[string,string][]):RichDocument=>({type:'doc',version:1,content:[
  paragraph(...links.flatMap(([label,href],index)=>[...index?[text(', ')]:[],text(label,link(href))]))]});
const hrefsOf=(document:RichDocument)=>Object.fromEntries((document.content[0] as {content:DocText[]}).content
  .filter(node=>node.text!==', ').map(node=>[node.text,(node.marks?.find(mark=>mark.type==='link')?.attrs as {href?:string}|undefined)?.href??null]));

// The project keeps the source key, but numbers went apart: the source issue SHOP-3 is SHOP-2 in Taskcup, and SHOP-3 in Taskcup
// is an issue created there. A Taskcup link names the Taskcup issue, so it never becomes the source issue with the same key.
test('a Taskcup issue link reaches the source as the issue it names in Taskcup, not a source issue with the same key',async t=>{
  const f=await twoWay(t);
  const {projectId}=(await f.status())!;
  const created=await f.request(f.admin,'/projects/'+projectId+'/issues','POST',{title:'Создана в Taskcup'});
  assert.equal(created.status,201,await created.clone().text());
  assert.equal(((await created.json()) as {key:string}).key,'SHOP-3');
  await f.db.pool.query("UPDATE peer_sync_bindings SET remote_key='SHOP-3' WHERE id=$1",[(await f.binding(2)).id]);
  const {id:binding}=await f.binding(1);
  const {document}=await writebackDescription(f.db.pool,f.siteId,binding,{description:'',plain:false,
    document:linked(['местная','/browse/SHOP-3'],['перенесённая','/browse/SHOP-2'])});
  assert.deepEqual(hrefsOf(document),{местная:null,перенесённая:'https://youtrack.example/issue/SHOP-3'});
});

// A source link inside a project whose key changed in Taskcup opens the issue through its transfer card; written back,
// it is the source address of that issue again.
test('a link through the transfer card reaches the source as the source address of the issue',async t=>{
  const f=await twoWay(t);
  const {projectId}=(await f.status())!;
  const {id:binding}=await f.binding(1);
  const card='/api/projects/'+projectId+'/imported-issue-cards/'+f.siteId+'/';
  const {document}=await writebackDescription(f.db.pool,f.siteId,binding,{description:'',plain:false,
    document:linked(['вторая',card+'SHOP-2'],['чужая','/api/projects/'+projectId+'/imported-issue-cards/'+randomUUID()+'/SHOP-2'],['неизвестная',card+'SHOP-9'])});
  assert.deepEqual(hrefsOf(document),{вторая:'https://youtrack.example/issue/SHOP-2',чужая:null,неизвестная:null});
});

test('an absolute address of this installation stays in Taskcup and is written to the source once without it',async t=>{
  const f=await twoWay(t);
  const base=(await f.db.pool.query<{base:string}>("SELECT coalesce(admin_site_setting('baseUrl')#>>'{}',$1) AS base",[process.env.APP_ORIGIN??'http://localhost:5173'])).rows[0]!.base;
  const other=base+'/browse/'+f.issueKey(2),board=base+'/projects/SHOP/board';
  const description='Вместе с '+other+' по [доске]('+board+')',title='Сверить с '+other;
  await f.edit(1,{title,description});
  const patch=await f.written(patches=>patches.find(row=>row.description&&row.title),'the edit did not reach the source');
  assert.equal(patch.title,'Сверить с https://youtrack.example/issue/SHOP-2');
  const markdown=youtrackDescription(patch.description!);
  assert.ok(markdown.includes('https://youtrack.example/issue/SHOP-2') && markdown.includes('доске') && !markdown.includes(new URL(base).host),markdown);
  const local=async()=>(await f.db.pool.query<{title:string;description:string;document:string}>(
    'SELECT title,description,description_doc::text AS document FROM issues WHERE id=$1',[(await f.binding(1)).issue])).rows[0]!;
  for (let turn=0;turn<2;turn++) {
    // The source shows the written copy as its latest edit on every following pass.
    f.source.changeItems=[f.source.issue(1)];
    await f.wake();
    await f.idle();
  }
  assert.equal(f.source.patches.length,1,'the removed address is not a difference to write again');
  const kept=await local();
  assert.equal(kept.title,title);
  assert.ok(kept.document.includes(board) && kept.document.includes(other),kept.document);
  assert.ok((await f.problems()).every(row=>row.reason==='missing-priority'),'no conflict and no failed write');
});

test('a title whose write was not acknowledged is recognized by what was sent',async t=>{
  const f=await twoWay(t);
  const title='Дубль '+(process.env.APP_ORIGIN??'http://localhost:5173')+'/browse/'+f.issueKey(2);
  let interrupted=false;
  f.source.after=()=>{
    if (interrupted) return undefined;
    interrupted=true;
    return new SourceFailure('retry');
  };
  await f.edit(1,{title});
  await until(async()=>interrupted||undefined,'the write was not attempted',20_000);
  const settled=await until(async()=>{
    const {rows:[row]}=await f.db.pool.query<{title:string;state:string;parked:boolean}>(`SELECT i.title,b.state,b.sync_ready_at='infinity' AS parked
      FROM issues i JOIN peer_sync_bindings b ON b.issue_id=i.id WHERE b.id=$1`,[(await f.binding(1)).id]);
    return row?.parked?row:undefined;
  },'the interrupted write did not settle',30_000);
  assert.deepEqual([settled.title,settled.state],[title,'synced']);
  assert.equal(f.source.patches.length,1,'the landed title is not written again');
  const {rows}=await f.db.pool.query("SELECT FROM issue_history WHERE issue_id=$1 AND field='peerSync.conflict'",[(await f.binding(1)).issue]);
  assert.equal(rows.length,0,'the source copy of the written title is not a source edit');
});
