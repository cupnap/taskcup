import assert from 'node:assert/strict';
import {test} from 'node:test';
import {origin,passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import type {SourceIssue} from '../src/modules/peer-sync/project-source';

const stamp='2025-03-01T04:05:06.000+0545';
const newTime=stamp;
const project=origin;
const old=sourceIssue(1);
async function cycle(f:Awaited<ReturnType<typeof passFixture<PassSource>>>,changes:SourceIssue[]) {
  f.source.changeItems=changes;
  const previous=f.source.calls.filter(c=>c.operation==='changes').length;
  await f.wake();
  await until(async()=>{
    const row=await f.passRow();
    return f.source.calls.filter(c=>c.operation==='changes').length>previous && row && !row.lease && row.remaining>10 ? row:undefined;
  },'delta did not commit',15000);
}

async function drain(f:Awaited<ReturnType<typeof passFixture<PassSource>>>) {
  const prior=f.source.calls.filter(c=>c.operation==='changes').length;
  await f.wake();
  await until(async()=>{
    const row=await f.passRow();
    return f.source.calls.filter(c=>c.operation==='changes').length>prior && row && !row.lease && row.remaining>10 ? row:undefined;
  },'delta did not commit',15000);
}

test('same id moves away and comes back renumbered, while a new id takes its former key',async t=>{
  const f=await passFixture(t,new PassSource(1));
  await f.start();
  await f.phase('changes');
  const [before]=await f.rows();
  const old=sourceIssue(1);
  await cycle(f,[{id:old.id,key:'OTHER-3',availability:'unavailable'}]);
  await cycle(f,[{...old,key:'SHOP-7',title:'Вернулась',updated:stamp},{...old,id:'99999',title:'Новая',updated:stamp}]);
  const rows=await f.rows();
  t.diagnostic(JSON.stringify({before,rows,status:await f.status()}));
  assert.deepEqual(rows.map(row=>[row.number,row.title]),[[1,'Вернулась'],[2,'Новая']]);
  assert.equal(rows[0]?.id,before?.id);
  for (const key of ['SHOP-1','SHOP-7']) {
    const issue=await f.request(f.admin,'/issues/'+key);
    assert.equal(issue.status,200);
    assert.equal((await issue.json()).id,before?.id);
  }
  assert.equal((await f.status())?.problems.find(p=>p.reason==='key-conflict')?.count,2);
  const report=await f.request(f.admin,f.path+'/report?remoteProject='+origin.id);
  assert.equal(report.status,200);
  const {items}=await report.json() as {items:{reason:string;sourceId:string}[]};
  assert.deepEqual(items.filter(problem=>problem.reason==='key-conflict').map(problem=>problem.sourceId).sort(),[old.id,'99999']);
});

test('removing the origin and re-adding the same remote gives access to existing receipts',async t=>{
  const f=await passFixture(t,new PassSource(1));
  await f.start();
  await f.phase('changes');
  const sitePath=f.path.replace(/\/project-sync$/,'');
  const site=await (await f.request(f.admin,sitePath)).json();
  const version=site.version??1;
  const removed=await f.request(f.admin,sitePath+'?version='+version,'DELETE');
  t.diagnostic('origin removal status '+removed.status);
  assert.equal(removed.status,204);
  const {rows:[row]}=await f.db.pool.query('SELECT state,source_site_id FROM peer_project_passes');
  const sites=sitePath.slice(0,sitePath.lastIndexOf('/'));
  const added=await f.request(f.admin,sites,'POST',{name:'Warehouse reconnected',provider:'jira-cloud',baseUrl:'https://warehouse.example'});
  assert.equal(added.status,201);
  const next=await added.json();
  const newSite=sites+'/'+next.id;
  const configured=await f.request(f.admin,newSite+'/sync','PUT',{version:0,enabled:false,actorId:null,syncComments:true,
    syncAttachments:true,syncWorklogs:true,statuses:[],credential:{kind:'token',email:'operator@example.test',token:'new-fixture'}});
  assert.equal(configured.status,200);
  const target=newSite+'/project-sync';
  const restored=await f.request(f.admin,target+'/start','POST',{remoteProject:project.id,mapping:{types:{},statuses:{},priorities:{},people:{}}});
  t.diagnostic(JSON.stringify({row,http:restored.status,body:await restored.json()}));
  assert.ok(restored.ok);
});

test('a missing source priority is recorded and uses the required local default',async t=>{
  const source=new PassSource(1);
  const f=await passFixture(t,source);
  const initial=await f.start();
  const projectId=initial.pass!.projectId;
  await f.idle();
  const {rows:[choice]}=await f.db.pool.query(`SELECT p.id,p.name FROM issue_priorities p
    JOIN project_issue_priorities v ON v.id=p.id WHERE v.project_id=$1 AND NOT v.is_default LIMIT 1`,[projectId]);
  assert.ok(choice);
  await f.db.pool.query("UPDATE peer_project_passes SET mapping=jsonb_set(mapping,'{priorities}',jsonb_build_object('1',$1::text))",[choice.id]);
  source.changeItems=[{...old,priority:{id:'1',name:choice.name},updated:newTime}];
  await drain(f);
  const get=async()=>(await f.db.pool.query("SELECT priority_id FROM issues WHERE project_id=$1",[projectId])).rows[0].priority_id;
  assert.equal(await get(),choice.id);
  source.changeItems=[{...old,priority:null,updated:'2025-03-02T03:04:05Z'}];
  await drain(f);
  t.diagnostic(JSON.stringify({old:choice.id,afterNull:await get()}));
  const {rows:[required]}=await f.db.pool.query(`SELECT id FROM project_issue_priorities WHERE project_id=$1 AND is_default`,[projectId]);
  assert.equal(await get(),required.id);
  const {rows:[origin]}=await f.db.pool.query('SELECT source_priority FROM peer_project_issue_versions');
  assert.equal(origin.source_priority,null);
  assert.ok((await f.status())?.problems.some(problem=>problem.reason==='missing-priority'));
});


test('a relation resolves when the second source project is imported',async t=>{
  const source=new PassSource(1);
  const second={id:'418',key:'SHIPMENT',name:'Shipping'};
  const other={...sourceIssue(1),key:'SHIPMENT-1',id:'401'};
  source.projects=async()=>({items:[origin,second],next:null});
  const baseIssues=source.issues.bind(source);
  source.issues=async(project,cursor)=>project.id===second.id
    ? {items:[other],next:null,watermark:'checkpoint-1'}:baseIssues(project,cursor);
  source.issue=n=>({...sourceIssue(n),links:[{type:{id:'10',name:'Blocks'},inward:false,other}]});
  const f=await passFixture(t,source);
  await f.start();
  await f.phase('changes');
  const reports=await f.status();
  t.diagnostic(JSON.stringify(reports?.problems));
  const result=await f.request(f.admin,f.path+'/start','POST',{remoteProject:second.id,
    mapping:{types:{},statuses:{},priorities:{},people:{}}});
  assert.equal(result.status,200);
  await until(async()=>Boolean((await f.db.pool.query(`SELECT FROM peer_project_passes p
    JOIN peer_sync_bindings b ON b.site_id=p.site_id WHERE p.remote_project=$1 AND p.phase='changes'`,[second.id])).rowCount)||undefined,
  'second source project did not complete',15000);
  const links=await f.db.pool.query('SELECT id FROM issue_links');
  assert.equal(links.rowCount,1);
});

test('reporter changes while the imported creator stays fixed',async t=>{
  const source=new PassSource(1);
  const creator={id:'creator',name:'Creator',active:true};
  const reporter={id:'reporter',name:'Reporter',active:false};
  source.issue=n=>({...sourceIssue(n),creator,author:reporter});
  const f=await passFixture(t,source);
  const started=await f.request(f.admin,f.path+'/start','POST',{remoteProject:origin.id,
    mapping:{types:{},statuses:{},priorities:{},people:{[creator.id]:f.admin.id,[reporter.id]:f.member.id}}});
  assert.equal(started.status,200);
  await f.phase('changes');
  const attribution=async()=>(await f.db.pool.query(`SELECT i.author_id,i.creator_id,i.external_author,v.source_creator,v.source_author
    FROM peer_project_issue_versions v JOIN peer_sync_bindings b ON b.id=v.binding_id JOIN issues i ON i.id=b.issue_id`)).rows[0];
  const initial=await attribution();
  assert.equal(initial.author_id,f.member.id);
  assert.equal(initial.creator_id,f.admin.id);
  assert.equal(initial.external_author,null);
  assert.deepEqual(initial.source_creator,creator);
  assert.deepEqual(initial.source_author,reporter);
  source.changeItems=[{...source.issue(1),author:{id:'another',name:'Replacement',active:true},updated:newTime}];
  await drain(f);
  const current=await attribution();
  assert.equal(current.creator_id,initial.creator_id);
  assert.equal(current.external_author,'Replacement');
  assert.equal(current.source_author.id,'another');
});
