import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ProjectSyncReportPage} from '@taskcup/shared';
import type {SourceIssueIdentity,SourceItem,SourcePage,SourceProject,SourceWebLink} from '../src/modules/peer-sync/project-source';
import {origin,passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import {response} from './issues-fixture';

const plan={id:'1200000000000602',title:'Loading plan',url:'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view'};
const pull={id:'b7c1',title:'Pull request #42',url:'https://github.com/acme/docks/pull/42',summary:'Merged'};

class LinkedSource extends PassSource {
  links:SourceWebLink[]=[plan,pull];
  revision=0;
  override issue=(number:number)=>({...sourceIssue(number),title:'Поставка '+this.revision,attachments:1});
  override async details(project:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],page:string|null):Promise<SourcePage<SourceItem>> {
    const result=await super.details(project,issue,kind,page);
    return kind==='attachment'?{...result,links:this.links}:result;
  }
  edit() {
    this.revision++;
    this.changeItems=[this.issue(1)];
  }
}

async function transferred(t:Parameters<typeof passFixture>[0],links?:SourceWebLink[]) {
  const source=new LinkedSource(1);
  if (links) source.links=links;
  const f=await passFixture(t,source);
  await f.start();
  await f.idle();
  const shown=async()=>(await response<{items:{id:string;object:{title:string;url:string;summary?:string}}[]}>(
    await f.request(f.admin,'/issues/SHOP-1/remote-links'),200)).items;
  const report=async()=>(await response<ProjectSyncReportPage>(await f.request(f.admin,f.path+'/report?remoteProject='+origin.id),200)).items;
  // The attachment page is read again only after the source changes the issue.
  const reread=async()=>{
    source.edit();
    const reads=source.calls.filter(call=>call.operation==='attachment').length;
    await f.wake();
    await until(()=>source.calls.filter(call=>call.operation==='attachment').length>reads||undefined,'the links were not read again',20_000);
    await until(async()=>(await f.db.pool.query('SELECT FROM peer_project_detail_pages')).rowCount===0||undefined,'the link page did not finish',20_000);
    await f.idle();
  };
  return {...f,source,shown,report,reread};
}

test('links attached in the source become web links and follow the source',async t=>{
  const f=await transferred(t);
  assert.deepEqual((await f.shown()).map(link=>link.object).sort((a,b)=>a.title.localeCompare(b.title)),[
    {title:plan.title,url:plan.url},{title:pull.title,url:pull.url,summary:pull.summary}]);
  assert.ok(!(await f.report()).some(row=>row.reason==='link-attachment'));
  const before=await f.shown();
  await f.reread();
  assert.deepEqual(await f.shown(),before,'an unchanged link is not written again');
  f.source.links=[{...plan,title:'Loading plan, ramp B'}];
  await f.reread();
  assert.deepEqual((await f.shown()).map(link=>[link.id,link.object]),
    [[before.find(link=>link.object.url===plan.url)!.id,{title:'Loading plan, ramp B',url:plan.url}]],'a renamed link is updated in place, a removed one leaves');
});

test('a web link changed or deleted in Taskcup is not overwritten by the source',async t=>{
  const f=await transferred(t);
  const links=await f.shown(),drive=links.find(link=>link.object.url===plan.url)!,code=links.find(link=>link.object.url===pull.url)!;
  const edited={object:{title:'Plan approved by the shift lead',url:plan.url}};
  assert.equal((await f.request(f.admin,'/issues/SHOP-1/remote-links/'+drive.id,'PUT',edited)).status,204);
  assert.equal((await f.request(f.admin,'/issues/SHOP-1/remote-links/'+code.id,'DELETE')).status,204);
  f.source.links=[{...plan,title:'Loading plan v2'},{...pull,title:'Pull request #42: docks'}];
  await f.reread();
  assert.deepEqual((await f.shown()).map(link=>link.object),[edited.object]);
  assert.deepEqual((await f.report()).filter(row=>row.reason==='conflict').map(row=>[row.kind,row.sourceId]),[['attachment',plan.id]]);
  f.source.links=[];
  await f.reread();
  assert.deepEqual((await f.shown()).map(link=>link.object),[edited.object],'a link edited in Taskcup stays when the source drops its own');
});

test('a link Taskcup cannot store is reported with its address and the others still arrive',async t=>{
  const note={id:'local-1',title:'Runbook',url:'notion://acme/runbook'};
  const crowd=Array.from({length:101},(_,index)=>({id:'doc-'+index,title:'Document '+index,url:'https://docs.example/'+index}));
  const f=await transferred(t,[note,...crowd]);
  assert.equal((await f.db.pool.query('SELECT FROM issue_remote_links')).rowCount,100);
  const lost=(await f.report()).filter(row=>row.reason==='link-attachment');
  assert.deepEqual(lost.map(row=>[row.kind,row.issueKey,row.sourceId,row.values]).sort(),
    [['attachment','SHOP-1','doc-100',['Document 100','https://docs.example/100']],['attachment','SHOP-1','local-1',['Runbook','notion://acme/runbook']]].sort());
  f.source.links=[{...note,url:'https://notion.example/runbook'}];
  await f.reread();
  assert.deepEqual((await f.shown()).map(link=>link.object.url),['https://notion.example/runbook']);
  assert.ok(!(await f.report()).some(row=>row.reason==='link-attachment' && row.sourceId==='local-1'),'a link that arrived leaves the report');
});

test('a link that carries access is neither stored nor repeated in the report, its file or the log',async t=>{
  const secret='MARKER-'+'4f1d';
  const shared={id:'drive',title:'Plan https://files.example/plan?token='+secret,url:'https://drive.google.com/file/d/1AbC/view?resourcekey=0-x1Y2&usp=sharing'};
  const withAccess=[{id:'signed',title:'Waybill',url:'https://files.example/waybill.pdf?X-Amz-Expires=600&X-Amz-Signature='+secret},
    {id:'login',title:'https://reader:'+secret+'@files.example/report',url:'https://reader:'+secret+'@files.example/report'},
    {id:'fragment',title:'Dashboard',url:'https://board.example/#access_token='+secret}];
  const written:string[]=[];
  for (const stream of [process.stdout,process.stderr]) {
    const write=stream.write.bind(stream) as (...args:unknown[])=>boolean;
    t.mock.method(stream,'write',(...args:unknown[])=>{written.push(String(args[0]));return write(...args);});
  }
  const f=await transferred(t,[shared,...withAccess]);
  assert.deepEqual((await f.shown()).map(link=>link.object),[{title:'Plan https://files.example/plan',url:shared.url}]);
  const lost=(await f.report()).filter(row=>row.reason==='secret-link');
  assert.deepEqual(lost.map(row=>[row.kind,row.issueKey,row.sourceId,row.values]).sort(),[
    ['attachment','SHOP-1','fragment',['Dashboard','https://board.example']],
    ['attachment','SHOP-1','login',['https://files.example/report','https://files.example/report']],
    ['attachment','SHOP-1','signed',['Waybill','https://files.example/waybill.pdf']]]);
  const file=await f.request(f.admin,f.path+'/report.csv?remoteProject='+origin.id);
  assert.equal(file.status,200);
  assert.ok(!(await file.text()).includes(secret));
  const stored=(await f.db.pool.query("SELECT coalesce(jsonb_agg(to_jsonb(r)),'[]')::text AS rows FROM peer_project_reports r")).rows[0].rows as string;
  assert.ok(!stored.includes(secret) && !written.join('').includes(secret));
  f.source.links=[{...shared,url:shared.url+'&access_token='+secret},...withAccess.map(link=>({...link,url:'https://files.example/'+link.id}))];
  await f.reread();
  assert.deepEqual((await f.shown()).map(link=>link.object.url).sort(),withAccess.map(link=>'https://files.example/'+link.id).sort(),
    'a link that gained access leaves, the ones that lost it arrive');
  assert.deepEqual((await f.report()).filter(row=>row.reason==='secret-link').map(row=>row.sourceId),['drive']);
});

test('a link deleted or edited in Taskcup keeps that state when the source drops it and brings it back',async t=>{
  const f=await transferred(t);
  const links=await f.shown(),drive=links.find(link=>link.object.url===plan.url)!,code=links.find(link=>link.object.url===pull.url)!;
  const edited={title:'Plan approved by the shift lead',url:plan.url};
  assert.equal((await f.request(f.admin,'/issues/SHOP-1/remote-links/'+code.id,'DELETE')).status,204);
  assert.equal((await f.request(f.admin,'/issues/SHOP-1/remote-links/'+drive.id,'PUT',{object:edited})).status,204);
  for (const links of [[],[plan,pull],[],[{...plan,title:'Loading plan v3'},{...pull,summary:'Reopened'}]]) {
    f.source.links=links;
    await f.reread();
    assert.deepEqual((await f.shown()).map(link=>link.object),[edited]);
  }
});

test('an address hidden in another one or spelled without slashes leaks nowhere, not even into the history of its removal',async t=>{
  const secret='MARKER-'+'7c2e',secured='https://files.example/waybill?access_token='+secret;
  const redirect='https://go.example/?redirect='+encodeURIComponent(encodeURIComponent(secured));
  const f=await transferred(t,[plan,{id:'redirected',title:'Open '+redirect,url:redirect},{id:'minutes',title:'Minutes '+redirect,url:'https://files.example/minutes'},
    {id:'no-slashes',title:'Waybill',url:'https:files.example/waybill?access_token='+secret}]);
  const places=async()=>{
    const csv=await f.request(f.admin,f.path+'/report.csv?remoteProject='+origin.id);
    assert.equal(csv.status,200);
    const {rows}=await f.db.pool.query("SELECT new_value FROM issue_history WHERE field='remoteLink'");
    assert.ok(rows.length>0);
    return Object.entries({links:JSON.stringify(await f.shown()),history:JSON.stringify(rows),report:JSON.stringify(await f.report()),csv:await csv.text()})
      .filter(([,text])=>text.includes(secret)).map(([place])=>place);
  };
  assert.deepEqual((await f.shown()).map(link=>link.object.url).sort(),[plan.url,'https://files.example/minutes'].sort());
  assert.deepEqual((await f.report()).filter(row=>row.reason==='secret-link').map(row=>[row.sourceId,row.values]).sort(),
    [['no-slashes',['Waybill','https://files.example/waybill']],['redirected',['Open https://go.example','https://go.example']]]);
  assert.deepEqual(await places(),[]);
  // A title written before such addresses were recognised.
  await f.db.pool.query("UPDATE issue_remote_links SET data=jsonb_set(data,'{object,title}',to_jsonb($1::text)) WHERE data->'object'->>'url'=$2",['Plan '+secured,plan.url]);
  f.source.links=[];
  await f.reread();
  assert.deepEqual(await f.shown(),[]);
  assert.deepEqual(await places(),[]);
});
