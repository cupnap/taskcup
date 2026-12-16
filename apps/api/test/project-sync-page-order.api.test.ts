import assert from 'node:assert/strict';
import {test} from 'node:test';
import {PassSource,passFixture,sourceIssue} from './fixtures/project-sync-pass';
import type {SourceIssueIdentity,SourceProject} from '../src/modules/peer-sync/project-source';
import {until} from './fixtures/webhooks';

const original=sourceIssue(1);
const renamed={...original,key:'SHOP-7',title:'Переименованная поставка',updated:'2025-03-01T04:05:06Z'};
const reused={...sourceIssue(2),key:original.key};

for (const [label,pages] of Object.entries({
  'conflict before release':[original,reused,renamed],
  'release before conflict':[original,renamed,reused],
  'stale page after rename':[renamed,original,reused],
  'new owner first':[reused,original,renamed],
  'old observation last':[reused,renamed,original],
  'release and new owner before old observation':[renamed,reused,original],
})) {
  test('snapshot imports each stable ID once across pages: '+label,async t=>{
    class ChangingSource extends PassSource {
      async readIssue(_project:SourceProject,requested:SourceIssueIdentity) {
        return requested.id===original.id?renamed:reused;
      }
    }
    const source=new ChangingSource(pages.length,1);
    source.issue=index=>pages[index-1]!;
    const f=await passFixture(t,source);
    await f.start();
    await f.idle();
    const {rows}=await f.db.pool.query(`SELECT b.remote_id,b.remote_key,i.title FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id
      JOIN peer_project_passes p ON p.site_id=b.site_id WHERE p.source_site_id=$1 ORDER BY b.remote_id`,[f.site.id]);
    assert.deepEqual(rows,[renamed,reused].map(issue=>({remote_id:issue.id,remote_key:issue.key,title:issue.title})));
  });
}

test('a scan-only provider retries a disputed ID when a later delta releases its key',async t=>{
  const source=new PassSource(2,1);
  source.issue=index=>index===1?original:reused;
  const f=await passFixture(t,source);
  await f.start();
  await f.idle();
  assert.equal((await f.rows()).length,1);
  assert.equal((await f.status())?.problems.find(problem=>problem.reason==='key-conflict')?.count,2);
  source.issue=index=>index===1?renamed:reused;
  source.changeItems=[renamed];
  await f.wake();
  await until(async()=>{
    const pass=await f.passRow();
    return source.calls.filter(call=>call.operation==='changes').length>=2 && !pass?.lease && pass?.remaining!>10 || undefined;
  },'delta did not commit');
  assert.deepEqual((await f.rows()).map(row=>row.title),[renamed.title,reused.title]);
});

test('snapshot reconciliation retries every missing transferable ID and reports the remaining discrepancy',async t=>{
  const checked:string[]=[];
  class RefreshingSource extends PassSource {
    async readIssue(_project:SourceProject,requested:SourceIssueIdentity) {
      checked.push(requested.id);
      return {...sourceIssue(Number(requested.id)-30000),title:requested.id===original.id?'Corrected':'Rejected'};
    }
  }
  const source=new RefreshingSource(2,1);
  source.issue=index=>({...sourceIssue(index),title:'Rejected'});
  const f=await passFixture(t,source);
  await f.db.pool.query(`CREATE FUNCTION refuse_title() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.title='Rejected' THEN RAISE EXCEPTION 'fixture refused this title'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER reject_title BEFORE INSERT ON issues FOR EACH ROW EXECUTE FUNCTION refuse_title()`);
  await f.start();
  await f.idle();
  assert.deepEqual(checked.sort(),[original.id,reused.id]);
  assert.deepEqual((await f.rows()).map(row=>row.title),['Corrected']);
  const report=await (await f.request(f.admin,f.path+'/report?remoteProject='+f.selection.remoteProject)).json();
  assert.deepEqual(report.items.filter((item:{reason:string})=>item.reason==='invalid-record').map((item:{sourceId:string})=>item.sourceId),[reused.id]);
});

for (const size of [2,103]) test(size+' current source records can exchange occupied keys while keeping their local identities',async t=>{
  const source=new PassSource(size,size===2?1:25);
  const live=Array.from({length:size},(_,i)=>sourceIssue(i+1));
  source.issue=index=>live[index-1]!;
  Object.assign(source,{readIssue:async(_project:SourceProject,requested:SourceIssueIdentity)=>live.find(issue=>issue.id===requested.id)!});
  const f=await passFixture(t,source);
  await f.start();
  await f.idle();
  const bindings=async()=>(await f.db.pool.query(`SELECT b.remote_id,b.remote_key,b.issue_id FROM peer_sync_bindings b
    JOIN peer_project_passes p ON p.site_id=b.site_id WHERE p.source_site_id=$1 ORDER BY b.remote_id`,[f.site.id])).rows;
  const initial=await bindings();
  const keys=live.map(issue=>issue.key);
  for (const [index,issue] of live.entries()) live[index]={...issue,key:keys[(index+1)%size]!};
  await f.db.pool.query('UPDATE peer_project_passes SET next_snapshot_at=now(),ready_at=now()');
  await until(async()=>{
    const pass=await f.passRow();
    return source.calls.filter(call=>call.operation==='changes').length>=2 && !pass?.lease && pass?.remaining!>10 || undefined;
  },'second snapshot did not drain',45_000);
  assert.deepEqual(await bindings(),initial.map((row,index)=>({...row,remote_key:live[index]!.key})));
});

test('an unconfirmed retry still waits for the current key owner to move',async t=>{
  const source=new PassSource(2,1);
  source.issue=index=>index===1?original:reused;
  let confirmed=false;
  Object.assign(source,{readIssues:async()=>confirmed?[renamed,reused]:[original]});
  const f=await passFixture(t,source);
  await f.start();
  await f.idle();
  assert.equal((await f.status())?.problems.find(problem=>problem.reason==='unconfirmed-absence')?.count,1);
  confirmed=true;
  source.changeItems=[renamed];
  await f.wake();
  await until(async()=>{
    const pass=await f.passRow();
    return source.calls.filter(call=>call.operation==='changes').length>=2 && !pass?.lease && pass?.remaining!>10 || undefined;
  },'delta did not commit');
  assert.deepEqual((await f.rows()).map(row=>row.title),[renamed.title,reused.title]);
});
