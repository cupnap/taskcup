import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createApp} from '../src/bootstrap';
import {Database} from '../src/core';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {created,origin,passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {gate} from './fixtures/peer-sync-sites';
import {until} from './fixtures/webhooks';
import {response} from './issues-fixture';

for (const interruption of ['pause','disconnect','revoked','offline'] as const) {
  test('a snapshot resumes at its committed page after '+interruption+' during the next request',async t=>{
    const f=await passFixture(t,new PassSource());
    let reached=false;
    const release=gate();
    t.after(release.resolve);
    const install=()=>{f.source.before=async(operation,cursor)=>{
      if(operation==='issues' && cursor==='2') {
        reached=true;
        await release.promise;
      }
    };};
    await f.start(install);
    await until(async()=>{await f.healthy();return reached||undefined;},'worker never reached the second page',15_000);
    try {
      assert.deepEqual((await f.rows()).map(row=>row.number),[1,2]);
      assert.equal((await f.passRow())?.checkpoint.page,'2');
      if(interruption==='pause'||interruption==='disconnect') {
        await f.control(interruption);
      } else {
        f.source.mode=interruption;
      }
    } finally {release.resolve();}
    if(interruption==='offline') {
      await until(async()=>{
        const pass=await f.passRow();return pass&&!pass.lease&&pass.remaining>45?pass:undefined;
      },'Retry-After must be saved without moving the page checkpoint',15_000);
    } else {
      const expected=interruption==='pause'?'paused':interruption==='disconnect'?'disconnected':'authorization';
      await until(async()=>{
        const pass=await f.passRow();return pass?.state===expected&&!pass.lease?pass:undefined;
      },'worker must release the lease in '+expected,15_000);
    }
    assert.equal((await f.passRow())?.checkpoint.page,'2');
    assert.deepEqual((await f.rows()).map(row=>row.number),[1,2]);
    f.source.mode='up';
    if(interruption==='offline')await f.wake();
    else await f.control('resume');
    await f.phase('changes');
    assert.deepEqual((await f.rows()).map(row=>row.title),[1,2,3].map(n=>sourceIssue(n).title));
  });
}

test('overlapping change pages are idempotent and preserve a local edit and an unavailable source',async t=>{
  const f=await passFixture(t,new PassSource());
  await f.start();
  await f.phase('changes');
  const first=await f.rows();
  assert.equal(first.length,3);
  const target=(await f.status())!.projectId;
  async function receipts() {
    return (await f.db.pool.query(`SELECT
      (SELECT count(*) FROM issue_history h JOIN issues i ON i.id=h.issue_id WHERE i.project_id=$1) AS history,
      (SELECT count(*) FROM outbox_events WHERE payload->>'projectId'=$1::text) AS events`,[target])).rows[0];
  }
  async function poll() {
    // A cycle that still holds its lease schedules the next one when it commits, which would undo the wake below.
    await until(async()=>!(await f.passRow())?.lease||undefined,'the previous cycle has not committed',12_000);
    const before=f.source.calls.filter(call=>call.operation==='changes').length;
    await f.wake();
    await until(()=>f.source.calls.filter(call=>call.operation==='changes').length>before||undefined,'change page was not requested',12_000);
    await until(async()=>!(await f.passRow())?.lease||undefined,'change page has not committed',12_000);
  }
  const effects=await f.db.pool.query(`SELECT type,count(*)::int AS count FROM outbox_events
    WHERE payload->>'projectId'=$1 AND type=ANY($2) GROUP BY type ORDER BY type`,
  [target,['peer-sync.project.batch','issue.created','issue.updated','issue.comment.added','peer-sync.binding.changed']]);
  assert.deepEqual(effects.rows,[{type:'peer-sync.project.batch',count:2}]);
  const originalEvents=await receipts();
  f.source.changeItems=[1,2,3].map(sourceIssue);
  await poll();
  assert.deepEqual(await f.rows(),first);
  assert.deepEqual(await receipts(),originalEvents);
  f.source.changeItems=[{...sourceIssue(2),title:'Исправленная отгрузка',updated:'2022-01-02T03:04:05.000Z'}];
  await poll();
  const changed=await f.rows();
  assert.equal(changed[1]!.title,'Исправленная отгрузка');
  assert.deepEqual([changed[0],changed[2]],[first[0],first[2]]);
  await response(await f.request(f.admin,'/issues/'+origin.key+'-1','PATCH',{title:'Местная правка'}),200);
  f.source.changeItems=[{...sourceIssue(1),title:'Удалённая правка',updated:'2023-01-02T03:04:05.000Z'},
    {id:sourceIssue(3).id,key:sourceIssue(3).key,availability:'unavailable'}];
  await poll();
  const result=await f.rows();
  assert.equal(result[0]!.title,'Местная правка');
  assert.equal(result[0]!.state,'field-conflict');
  assert.equal(result[2]!.title,first[2]!.title);
  assert.equal(result[2]!.state,'remote-unavailable');
  const {rows:[timestamp]}=await f.db.pool.query('SELECT created_at FROM issues WHERE id=$1',[result[0]!.id]);
  assert.equal(timestamp.created_at.toISOString(),created);
});

test('comments, time and file contents survive an interrupted download with their original attribution',async t=>{
  const source=new PassSource(1);
  source.withDetails=true;
  const stamp={created,updated:created,author:{id:'content-user',active:false,name:'Shipping clerk'}};
  const text=(value:string)=>({text:value,warnings:[]});
  source.detailsByKind={
    comment:[{...stamp,id:'c1',kind:'comment',restricted:false,body:text('Отправлено')},
      {...stamp,id:'c2',kind:'comment',restricted:true,body:text('Для сотрудников склада')}],
    worklog:[{...stamp,id:'w1',kind:'worklog',restricted:false,started:created,seconds:3600,body:text('Упаковано')}],
    attachment:[{...stamp,id:'a1',kind:'attachment',size:3,name:'note.txt',mediaType:'text/plain'}],
  };
  const f=await passFixture(t,source);
  await f.start(()=>{source.before=async operation=>{
    if(operation==='download')source.mode='offline';
  };});
  await until(async()=>{
    const pass=await f.passRow();
    return source.calls.some(call=>call.operation==='download')&&pass&&!pass.lease&&pass.remaining>45?pass:undefined;
  },'attachment retry was not checkpointed',15_000);
  const target=(await f.rows())[0]!.id;
  assert.equal((await f.db.pool.query('SELECT count(*)::int AS files FROM issue_attachments WHERE issue_id=$1',[target])).rows[0].files,0);
  source.before=async()=>{};
  source.mode='up';
  await f.wake();
  await until(async()=>{
    const {rows:[row]}=await f.db.pool.query(`SELECT count(*)::int AS items FROM peer_sync_items mapped
      JOIN peer_sync_bindings b ON b.id=mapped.binding_id WHERE b.issue_id=$1`,[target]);
    return row.items===3||undefined;
  },'three public items did not acquire durable receipts',20_000);
  const {rows:comments}=await f.db.pool.query(`SELECT body,created_at,external_author->>'name' AS name
    FROM issue_comments WHERE issue_id=$1`,[target]);
  assert.deepEqual(comments,[{body:'Отправлено',created_at:new Date(created),name:stamp.author.name}]);
  const {rows:time}=await f.db.pool.query(`SELECT seconds,started_at,created_at,external_author->>'name' AS name
    FROM worklog_entries WHERE issue_id=$1`,[target]);
  assert.deepEqual(time,[{seconds:3600,started_at:new Date(created),created_at:new Date(created),name:stamp.author.name}]);
  const {rows:files}=await f.db.pool.query('SELECT id,name,size,created_at,external_author FROM issue_attachments WHERE issue_id=$1',[target]);
  assert.equal(files.length,1);
  const {id,...file}=files[0];
  assert.deepEqual(file,{name:'note.txt',size:3,created_at:new Date(created),external_author:stamp.author.name});
  const downloaded=await f.request(f.admin,'/issues/'+origin.key+'-1/attachments/'+id);
  assert.equal(downloaded.status,200);
  assert.equal(await downloaded.text(),'abc');
  assert.ok((await f.status())?.problems.some(problem=>problem.reason==='restricted-comment'));
});

test('key collision and missing project creation rights leave zero imported state',async t=>{
  const f=await passFixture(t,new PassSource());
  const mapping={statuses:{},types:{},priorities:{},people:{}};
  const start=()=>f.request(f.admin,f.path+'/start','POST',{...f.selection,mapping});
  const importedState=async()=>(await f.db.pool.query(`SELECT
    (SELECT count(*)::int FROM peer_project_passes) AS passes,
    (SELECT count(*)::int FROM peer_sync_bindings) AS bindings,
    (SELECT count(*)::int FROM issues) AS issues`)).rows[0];
  const initial=await importedState();
  const preview=await f.request(f.admin,f.path+'/preview','POST',f.selection);
  assert.equal(preview.ok,true);
  assert.equal((await preview.json()).keyOccupied,false);
  assert.deepEqual(await importedState(),initial);
  await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
  const denied=await start();
  assert.equal(denied.status,403);
  assert.deepEqual(await importedState(),initial);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await f.project(origin.key);
  const conflict=await f.request(f.admin,f.path+'/preview','POST',f.selection);
  assert.equal(conflict.ok,true);
  assert.equal((await conflict.json()).keyOccupied,true);
  const result=await start();
  assert.equal(result.status,409);
  assert.equal((await result.json()).error.code,'PROJECT_KEY_OCCUPIED');
  assert.deepEqual(await importedState(),initial);
});

test('a fresh API instance reclaims an expired page lease and resumes from the committed cursor',async t=>{
  const source=new PassSource();
  const f=await passFixture(t,source);
  await f.start(()=>{source.before=async(operation,cursor)=>{
    if(operation==='issues'&&cursor==='2')source.mode='offline';
  };});
  await until(async()=>{
    const pass=await f.passRow();
    return pass?.checkpoint.page==='2'&&!pass.lease&&pass.remaining>45?pass:undefined;
  },'the outage did not leave page two pending',15_000);
  const initial=await f.rows();
  assert.equal(initial.length,2);
  await f.stopApp();
  source.mode='up';
  source.before=async()=>{};
  source.calls.length=0;
  // A killed replica could not release this lease. The replacement uses the usual claim query.
  const second=await createApp();
  try {
    const db=second.get(Database);
    await db.pool.query(`UPDATE peer_project_passes SET ready_at=now(),lease=gen_random_uuid(),
      lease_until=now()-interval '1 second' WHERE source_site_id=$1`,[f.site.id]);
    await second.listen(0,'127.0.0.1');
    const saved=await until(async()=>{
      const rows=(await db.pool.query(`SELECT i.id,i.number,i.xmin::text AS version FROM issues i JOIN peer_sync_bindings b ON b.issue_id=i.id
        JOIN peer_project_passes p ON p.site_id=b.site_id AND p.source_site_id=$1 WHERE p.phase='changes' ORDER BY i.number`,[f.site.id])).rows;
      return rows.length===3?rows:undefined;
    },'the new server never recovered the interrupted snapshot',15_000);
    assert.deepEqual(saved.slice(0,2).map(row=>[row.id,row.version]),initial.map(row=>[row.id,row.version]));
    assert.equal(source.calls.find(call=>call.operation==='issues')?.cursor,'2');
  } finally {await second.close();}
});

test('revoking the local administrator during a page read fences its pending writes',async t=>{
  const f=await passFixture(t,new PassSource());
  const release=gate();
  let active=false;
  await f.start(()=>{f.source.before=async(operation,cursor)=>{
    if(operation==='issues'&&cursor==='2'){active=true;await release.promise;}
  };});
  try {
    await until(()=>active||undefined,'second page was not in flight',15_000);
    await f.db.transaction(async({client})=>{
      await client.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
      await client.query('DELETE FROM project_members WHERE user_id=$1 AND project_id=$2',[f.admin.id,f.main.id]);
    });
  } finally {release.resolve();}
  await until(async()=>{
    const pass=await f.passRow();
    return pass?.state==='authorization'&&!pass.lease?pass:undefined;
  },'the worker did not stop after the actor lost access',15_000);
  assert.deepEqual((await f.rows()).map(row=>row.number),[1,2]);
  const actual=await f.request(f.admin,f.path+'/status?remoteProject='+origin.id);
  const missing=await f.request(f.admin,f.path.replace(f.site.id,'00000000-0000-4000-8000-000000000001')+'/status?remoteProject='+origin.id);
  assert.equal(actual.status,missing.status);
  assert.equal(actual.ok,false);
  assert.deepEqual(await actual.json(),await missing.json());
});

test('subtasks and links resolve the saved pairs when the target arrives on a later page',async t=>{
  const source=new PassSource(3,1);
  source.issue=number=>{
    const child=sourceIssue(number);
    const parent=sourceIssue(3);
    const other={id:parent.id,key:parent.key};
    if(number===1)Object.assign(child,{type:{id:'st',name:'Sub-task'},parent:other});
    if(number===2)child.links=[{type:{id:'7',name:'Blocks'},inward:false,other}];
    return child;
  };
  const f=await passFixture(t,source);
  await f.start();
  await f.phase('changes');
  await until(async()=>{
    const result=await f.rows();
    return result.length===3?result:undefined;
  },'the child was never revisited after its parent arrived',15_000);
  const target=(await f.status())!.projectId;
  const {rows:[child]}=await f.db.pool.query(`SELECT t.subtask,parent.number AS parent
    FROM issues i JOIN issue_types t ON t.id=i.type_id LEFT JOIN issues parent ON parent.id=i.parent_id
    WHERE i.project_id=$1 AND i.number=1`,[target]);
  assert.deepEqual(child,{subtask:true,parent:3});
  await until(async()=>{
    const links=(await f.db.pool.query(`SELECT a.number AS source,b.number AS target,l.kind FROM issue_links l
      JOIN issues a ON a.id=l.source_id AND a.project_id=$1 JOIN issues b ON b.id=l.target_id`,[target])).rows;
    return links.length===1&&links[0].source===2&&links[0].target===3&&links[0].kind==='blocks'||undefined;
  },'the forward link was never resolved to the two target issues',15_000);
});

test('a provider cursor that expires between pages replays without duplicate issues or batch events',async t=>{
  const f=await passFixture(t,new PassSource());
  let invalidated=false;
  await f.start(()=>{f.source.before=async(operation,cursor)=>{
    if(!invalidated && operation==='issues' && cursor==='2') {
      invalidated=true;
      throw new SourceFailure('invalid-cursor');
    }
  };});
  await f.phase('changes');
  assert.equal(invalidated,true);
  assert.deepEqual((await f.rows()).map(row=>row.number),[1,2,3]);
  const {rows}=await f.db.pool.query(`SELECT (payload->>'count')::int AS count FROM outbox_events WHERE type='peer-sync.project.batch'
    AND payload->>'projectId'=$1 ORDER BY count`,[(await f.status())!.projectId]);
  assert.deepEqual(rows,[{count:1},{count:2}]);
});

test('paused and disconnected passes stay manageable without contacting an offline or revoked source',async t=>{
  const f=await passFixture(t,new PassSource(1));
  await f.start();
  await f.idle();
  for (const [operation,state] of [['pause','paused'],['disconnect','disconnected']] as const) {
    f.source.mode='up';
    await f.control(operation);
    for(const mode of ['up','offline','revoked'] as const) {
      f.source.mode=mode;
      const before=f.source.calls.length;
      const pass=await f.status();
      assert.ok(pass);
      assert.equal(pass.state,state);
      assert.equal(pass.direction,'inbound');
      const list=await f.request(f.admin,f.path+'/passes');
      assert.equal(list.status,200);
      assert.deepEqual((await list.json()).items,[{...origin,state,phase:pass.phase,scanned:0,snapshotTotal:null}]);
      const rejected=await f.request(f.admin,f.path+'/control','POST',{...f.selection,operation:'enable-writeback'});
      assert.equal(rejected.status,409);
      const again=await f.status();
      assert.deepEqual(again,pass);
      assert.equal(f.source.calls.length,before);
    }
  }
  f.source.mode='up';
  await f.control('resume');
  const pending=await f.status();
  assert.ok(pending);
  assert.equal(pending.state,'running');
  assert.equal(pending.direction,'inbound');
  assert.equal((await f.rows()).length,1);
});
