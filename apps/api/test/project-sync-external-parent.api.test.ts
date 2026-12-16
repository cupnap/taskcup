import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncReportPage} from '@taskcup/shared';
import {searchIssues} from '../src/modules/peer-sync/providers/jira-project-issues';
import type {ProjectSource,SourceIssueIdentity} from '../src/modules/peer-sync/project-source';
import type {PeerTransport} from '../src/modules/peer-sync/remote-transport';
import {issue} from './fixtures/project-source-jira';
import {PassSource,origin,passFixture,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import {response} from './issues-fixture';

const external={id:'10602',key:'OTHER-62'},local={id:'30001',key:'SHOP-1'};
const task={id:'10001',name:'Задача',untranslatedName:'Task',level:'standard' as const};
const subtask={id:'10002',name:'Подзадача',untranslatedName:'Sub-task',level:'subtask' as const};
async function transfer(t:TestContext,orphan=false) {
  const fields={...issue.fields,project:origin,comment:{total:0},worklog:{total:0},attachment:[]};
  const issues=[
    {...local,fields:{...fields,issuetype:orphan?subtask:task,parent:external as SourceIssueIdentity|null}},
    ...orphan?[]:[{id:'30002',key:'SHOP-2',fields:{...fields,issuetype:subtask,parent:local}}],
  ];
  const transport={site:{baseUrl:'https://warehouse.example'},readPage:async(path:string)=>({status:200,headers:{},
    body:Buffer.from(JSON.stringify(path==='/serverInfo'?{serverTime:issue.fields.updated}:{isLast:true,issues}))})} as unknown as PeerTransport;
  const source=Object.assign(new PassSource(),{environment:async()=>({types:[task,subtask]}),
    issues:(...args:Parameters<ProjectSource['issues']>)=>searchIssues(transport,...args,false)});
  const f=await passFixture(t,source);
  await response(await f.request(f.admin,f.path+'/start','POST',{...f.selection,mapping:{types:{},statuses:{},priorities:{},people:{}}}),200);
  const pass=await f.idle();
  const report=await response<ProjectSyncReportPage>(await f.request(f.admin,f.path+'/report?remoteProject='+origin.id),200);
  const waiting=await f.db.pool.query('SELECT remote_id,parent_id FROM peer_project_waiting_children WHERE site_id=$1',[pass.site_id]);
  const reparent=async(parent:SourceIssueIdentity|null)=>{
    issues[0]!.fields.parent=parent;
    source.changeItems=(await searchIssues(transport,origin,{page:null,watermark:null},{projectKey:origin.key},true)).items;
    await f.wake();await f.idle();
  };
  return {...f,pass,report,waiting,reparent};
}

test('Jira imports a task with an external parent and keeps its subtask attached',async t=>{
  const f=await transfer(t);
  const {rows}=await f.db.pool.query(`SELECT i.number,p.number AS parent,c.level FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id
    JOIN issue_types t ON t.id=i.type_id JOIN issue_type_catalogue c ON c.id=t.catalogue_id
    LEFT JOIN issues p ON p.id=i.parent_id WHERE b.site_id=$1 ORDER BY i.number`,[f.pass.site_id]);
  assert.deepEqual(rows,[{number:1,parent:null,level:'standard'},{number:2,parent:1,level:'subtask'}]);
  assert.deepEqual(f.waiting.rows,[]);
  assert.deepEqual(f.report.items.filter(r=>r.reason==='external-parent').map(r=>r.issueKey),[local.key]);
  assert.ok(!f.report.items.some(r=>r.reason==='missing-parent'));
  const links=async()=>(await f.db.pool.query(`SELECT data->'object' AS object FROM issue_remote_links l JOIN peer_sync_bindings b USING(issue_id)
    WHERE b.site_id=$1 AND b.remote_id=$2`,[f.pass.site_id,local.id])).rows;
  const expected=[{object:{title:'OTHER-62',url:'https://warehouse.example/browse/OTHER-62'}}];
  assert.deepEqual(await links(),expected);
  await f.reparent(external);
  assert.deepEqual(await links(),expected);
  await f.reparent({id:'10603',key:'OTHER-63'});
  assert.deepEqual(await links(),[{object:{title:'OTHER-63',url:'https://warehouse.example/browse/OTHER-63'}}]);
  await f.reparent(null);
  assert.deepEqual(await links(),[]);
  assert.ok(!(await f.status())?.problems.some(r=>r.reason==='external-parent'));
});

test('Jira leaves a subtask with an external parent waiting and explains why',async t=>{
  const f=await transfer(t,true);
  assert.deepEqual(await f.rows(),[]);
  assert.deepEqual(f.waiting.rows,[{remote_id:local.id,parent_id:external.id}]);
  assert.ok(f.report.items.some(r=>r.reason==='external-parent' && r.issueKey===local.key));
});

test('a sequential source imports a task whose parent lives outside the project once a snapshot shows the parent absent',async t=>{
  // ClickUp: the top-level parent of a task can sit in another list (Tasks in Multiple Lists) and never reaches this pass.
  const outside={id:'86c1x9outside',key:'86c1x9outside'};
  const source=new PassSource(2,2);
  source.issue=number=>({...sourceIssue(number),id:'86c1x9'+String(number),key:'86c1x9'+String(number),numbering:'sequential' as const,
    parent:number===2?outside:null});
  const f=await passFixture(t,source);
  await f.start();
  await f.idle();
  assert.deepEqual((await f.rows()).map(row=>row.title),['Поставка 1'],'the parent may still arrive during the first snapshot');
  await f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=statement_timestamp(),ready_at=statement_timestamp() WHERE site_id=$1',[(await f.passRow())!.site_id]);
  await until(async()=>(await f.rows()).length===2 || undefined,'the task must not wait for a parent outside the project forever',20_000);
  const site=(await f.passRow())!.site_id;
  assert.deepEqual((await f.db.pool.query('SELECT remote_id FROM peer_project_waiting_children WHERE site_id=$1',[site])).rows,[]);
  const reasons=(await f.db.pool.query<{reason:string}>("SELECT reason FROM peer_project_reports WHERE site_id=$1 AND remote_id='86c1x92' ORDER BY reason",[site])).rows;
  assert.deepEqual(reasons.map(row=>row.reason).filter(reason=>reason.endsWith('parent')),['external-parent']);
});
