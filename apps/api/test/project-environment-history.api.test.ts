import assert from 'node:assert/strict';
import {test} from 'node:test';
import {jiraHistory} from '../src/modules/peer-sync/providers/jira-project-history';
import type {PeerTransport} from '../src/modules/peer-sync/remote-transport';
import {origin,PassSource,passFixture,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import {SourceFailure,type SourceIssueIdentity} from '../src/modules/peer-sync/project-source';

test('paged past edits keep their people, dates and IDs through replay, failed catch-up and permission withdrawal',async t=>{
  const date='2020-03-01T22:15:00.000Z',name='Former shipping operator';
  let sealed=false,offline=false,text='After',fetches=0;
  const source=Object.assign(new PassSource(1),{history:async(_project:unknown,ids:SourceIssueIdentity[],page:string|null)=>{
    fetches++;
    if (offline && page) throw new SourceFailure('retry',1000);
    return {next:page?null:'tail',visibleFields:{[ids[0]!.id]:sealed?[]:['title']},items:page||sealed?[]:[
      {id:'revision',issueId:ids[0]!.id,author:{id:'former',active:false,name},created:date,changes:[{field:'title',from:'Before',to:text}]}]};
  }});
  const f=await passFixture(t,source);
  await f.start();await f.phase('changes');
  const [issue]=await f.rows();
  assert.ok(issue);
  const rows=async()=>(await f.db.pool.query<{id:string;value:string}>(`SELECT id,new_value AS value FROM issue_history WHERE issue_id=$1
    AND created_at=$2 AND field='title'`,[issue.id,date])).rows;
  await until(async()=>(await rows()).length || undefined,'backdated change missing from the timeline',4500);
  const [initial]=await rows();
  const silent=await f.db.pool.query(`SELECT count(*)::int AS events FROM outbox_events e
    JOIN issue_history h ON h.xmin::text=e.writer_xid::text WHERE h.id=$1`,[initial!.id]);
  assert.equal(silent.rows[0]!.events,0);
  const delivery=await f.db.pool.query('SELECT writer_xid,webhook_writer FROM issue_history WHERE id=$1',[initial!.id]);
  assert.deepEqual(delivery.rows,[{writer_xid:null,webhook_writer:null}]);
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_history_stage')).rowCount,0);
  assert.equal(initial?.value,'After');
  const history=await f.request(f.admin,'/issues/SHOP-1/activity');
  assert.equal(history.status,200);
  assert.match(JSON.stringify(await history.json()),/Former shipping operator/);
  async function delta() {
    const before=fetches;
    source.changeItems=[{...sourceIssue(1),updated:new Date().toISOString()}];
    await f.wake();
    await until(async()=>fetches>=before+2 && (await f.passRow())?.lease===null || undefined,'history page did not finish',5000);
  }
  await delta();
  assert.deepEqual(await rows(),[initial]);
  text='Correction';offline=true;
  await delta();
  assert.deepEqual(await rows(),[initial]);
  offline=false;
  await f.wake();
  await until(async()=>(await rows())[0]?.value==='Correction'||undefined,'history retry missing',5000);
  assert.equal((await rows())[0]?.id,initial?.id);
  await f.db.pool.query('UPDATE issues SET title=$2 WHERE id=$1',[issue.id,'Local change']);
  sealed=true;
  await delta();
  assert.deepEqual(await rows(),[]);
});

test('closing a field between pages discards staged changes and a stale history cursor restarts its reading',async t=>{
  let worker=false,restarted=false,started=0,ended=0;
  const source=Object.assign(new PassSource(1),{history:async(_project:unknown,ids:SourceIssueIdentity[],page:string|null)=>{
    const id=ids[0]!.id;
    if (worker && page && !restarted) {restarted=true;throw new SourceFailure('invalid-cursor');}
    if (worker) {if (page) ended++;else started++;}
    return {next:page?null:'next',visibleFields:{[id]:page?['title']:['description','title']},items:[
      {id:page?'visible':'closed',issueId:id,author:null,created:'2018-01-02T03:04:05.000Z',
        changes:[{field:page?'title':'description',from:null,to:page?'Delivered':'Private instructions'}]}]};
  }});
  const f=await passFixture(t,source);
  await f.start(()=>{worker=true;});
  await until(async()=>ended>0 && !(await f.db.pool.query('SELECT FROM peer_project_history_reads')).rowCount || undefined,
    'history failed to restart and finish',9000);
  assert.equal(started,2);
  const issue=(await f.rows())[0]!;
  const {rows}=await f.db.pool.query("SELECT field,new_value AS value FROM issue_history WHERE issue_id=$1 AND created_at='2018-01-02T03:04:05Z'",[issue.id]);
  assert.deepEqual(rows,[{field:'title',value:'Delivered'}]);
});

test('archiving a local issue preserves its imported timeline and restricting the source preserves its timeline behind the issue level',async t=>{
  let reads=0;
  const source=Object.assign(new PassSource(1),{history:async(_project:unknown,ids:SourceIssueIdentity[])=>{
    reads++;
    return {next:null,visibleFields:{[ids[0]!.id]:['title']},items:[{id:'revision',issueId:ids[0]!.id,author:null,
      created:'2017-01-02T03:04:05.000Z',changes:[{field:'title',from:null,to:'Manifest'}]}]};
  }});
  const f=await passFixture(t,source);
  await f.start();await f.phase('changes');
  const issue=(await f.rows())[0]!;
  const rows=async()=>(await f.db.pool.query(`SELECT FROM issue_history WHERE issue_id=$1 AND created_at='2017-01-02T03:04:05Z'`,[issue.id])).rowCount;
  await until(async()=>await rows()===1||undefined,'source history was not imported',6000);
  await f.db.pool.query('UPDATE issues SET archived_at=clock_timestamp() WHERE id=$1',[issue.id]);
  const before=reads;
  source.changeItems=[{...sourceIssue(1),updated:new Date().toISOString()}];
  await f.wake();
  await until(async()=>reads>before && !(await f.db.pool.query('SELECT FROM peer_project_history_reads')).rowCount||undefined,
    'history not rechecked for archived issue',6000);
  assert.equal(await rows(),1,'a local archive may not delete visible source history');
  source.changeItems=[{id:sourceIssue(1).id,key:'SHOP-1',availability:'restricted'}];
  await f.wake();
  await until(async()=>(await f.rows())[0]?.state==='remote-unavailable'||undefined,'source restriction not processed',6000);
  assert.equal(await rows(),1,'managers retain the imported history');
});

test('overlapping changes wait for the next poll after the last history page',async t=>{
  const source=Object.assign(new PassSource(1),{history:async()=>({items:[],next:null})});
  source.changeItems=[source.issue(1)];
  const f=await passFixture(t,source);
  await f.start();
  await until(async()=>{
    const pass=await f.healthy();
    const waiting=pass?.phase==='changes' && pass.remaining>10 && !pass.lease;
    return waiting||undefined;
  },'the same overlapping window kept requesting issue history',4000);
  assert.ok(source.calls.filter(c=>c.operation==='changes').length<=2);
});

test('Jira bulk history imports a cleared due date without to or toString',async t=>{
  const {id,key}=sourceIssue(1),created='2020-03-01T22:15:00.000Z';
  const visible={issues:[{id,key,fields:{project:origin,security:null,duedate:null}}]};
  const changes={issueChangeLogs:[{issueId:id,changeHistories:[{id:'10082',created,author:null,items:[
    {field:'duedate',fieldtype:'jira',fieldId:'duedate',from:'2026-01-01',fromString:'2026-01-01'},
  ]}]}]};
  const transport={readPostPage:async(path:string)=>({status:200,headers:{},body:Buffer.from(JSON.stringify(
    path==='/issue/bulkfetch'?visible:changes))})} as unknown as PeerTransport;
  const f=await passFixture(t,Object.assign(new PassSource(1),{history:jiraHistory.bind(null,transport)}));
  await f.start();await f.idle();
  const [issue]=await f.rows();
  assert.ok(issue);
  const {rows}=await f.db.pool.query(`SELECT old_value,new_value FROM issue_history
    WHERE issue_id=$1 AND created_at=$2 AND field='dueDate'`,[issue.id,created]);
  assert.deepEqual(rows,[{old_value:'2026-01-01',new_value:null}]);
});
