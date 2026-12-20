import assert from 'node:assert/strict';
import {test} from 'node:test';
import {created,passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';
import {detailPage} from '../src/modules/peer-sync/providers/jira-project-details';
import type {PeerTransport} from '../src/modules/peer-sync/remote-transport';
const newTime='2025-03-01T04:05:06.000+0545';
const privateMarker='Партия, согласованная конфиденциально';
const comment={kind:'comment' as const,id:'81',author:null,created,updated:created,restricted:false,body:{text:privateMarker,warnings:[]}};
const project={id:'417',key:'SHOP',name:'Orders and shipping'};
const old=sourceIssue(1);

async function imported(f:Awaited<ReturnType<typeof passFixture<PassSource>>>) {
  await until(async()=>(await f.db.pool.query('SELECT FROM issue_comments WHERE body=$1',[privateMarker])).rowCount||undefined,'source comment was imported');
}

async function drain(f:Awaited<ReturnType<typeof passFixture<PassSource>>>) {
  const prior=f.source.calls.filter(c=>c.operation==='changes').length;
  await f.wake();
  await until(async()=>{
    const row=await f.passRow();
    return f.source.calls.filter(c=>c.operation==='changes').length>prior && row && !row.lease && row.remaining>10 ? row:undefined;
  },'delta did not commit',15000);
}

test('both mode with pair comments disabled still withdraws a newly restricted imported comment',async t=>{
  const source=new PassSource(1);
  source.withDetails=true;
  source.detailsByKind.comment=[comment];
  const f=await passFixture(t,source);
  await f.start();
  await f.phase('changes');
  await imported(f);
  // Isolate the project side of an enabled pass. The destination comment switch is false.
  await f.db.pool.query("UPDATE peer_project_passes SET direction='both'");
  // The pair worker also produces remote receipts without a project snapshot hash.
  await f.db.pool.query("UPDATE peer_sync_items SET project_hash=NULL,project_version=NULL WHERE kind='comment'");
  source.detailsByKind.comment=[{...comment,restricted:true,updated:newTime}];
  source.changeItems=[{...old,comments:1,updated:newTime}];
  await drain(f);
  const row=await f.db.pool.query('SELECT body FROM issue_comments WHERE body=$1',[privateMarker]);
  t.diagnostic(JSON.stringify({retained:row.rowCount,detailCalls:source.calls.filter(c=>c.operation==='comment')}));
  assert.equal(row.rowCount,0);
});
test('zero or fractional worklog must not take a valid 90 second row hostage',async t=>{
  const run=async(bad:number)=>{
    const fields={project,security:null};
    const transport={site:{baseUrl:'https://warehouse.example'},readPage:async(path:string)=>({status:200,headers:{},body:Buffer.from(JSON.stringify(
      path.includes('/worklog?')?{startAt:0,total:2,worklogs:[{id:'10020',created:newTime,started:newTime,updated:newTime,timeSpentSeconds:90},
        {id:'10021',created:newTime,started:newTime,updated:newTime,timeSpentSeconds:bad}]}:{id:old.id,key:old.key,fields}))})} as unknown as PeerTransport;
    try {
      const result=await detailPage(transport,project,old,'worklog',null,{projectKey:'SHOP'});
      t.diagnostic(JSON.stringify({bad,result}));
      return result.items.length>0;
    } catch (error) {
      t.diagnostic(JSON.stringify({bad,error:String(error)}));
      return false;
    }
  };
  assert.deepEqual([await run(0),await run(1.5)],[true,true]);
});
test('deleting the first comment between offset pages does not withdraw a different surviving comment',async t=>{
  const second={...comment,id:'82',body:{text:'Вторая запись осталась в Jira',warnings:[]}};
  const third={...comment,id:'83',body:{text:'Третья запись осталась в Jira',warnings:[]}};
  const source=new PassSource(1);
  source.withDetails=true;
  source.detailsByKind.comment=[comment,second,third];
  const f=await passFixture(t,source);
  await f.start();
  await f.phase('changes');
  let done=false;
  source.before=async(operation,cursor)=>{
    if(operation==='comment' && cursor==='1' && !done) {
      done=true;
      source.detailsByKind.comment=[second,third];
    }
  };
  source.changeItems=[{...old,comments:3,updated:newTime}];
  await drain(f);
  assert.equal(done,true);
  const local=(await f.db.pool.query("SELECT body FROM issue_comments ORDER BY body")).rows.map(row=>row.body);
  t.diagnostic(JSON.stringify({remainingInJira:source.detailsByKind.comment!.map(c=>c.id),local}));
  assert.ok(local.includes(second.body.text));
});
test('a regular project viewer loses access to the copy after Jira classification tightens',async t=>{
  const source=new PassSource(1);
  source.withDetails=true;
  source.detailsByKind.comment=[comment];
  const f=await passFixture(t,source);
  const started=await f.start();
  const projectId=started.pass!.projectId;
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[projectId,f.viewer.id]);
  await f.phase('changes');
  await imported(f);
  const read=()=>f.request(f.viewer,'/issues/SHOP-1/comments');
  assert.match(await (await read()).text(),new RegExp(privateMarker));
  source.changeItems=[{id:old.id,key:old.key,availability:'restricted'}];
  await drain(f);
  const res=await read();
  const body=await res.text();
  t.diagnostic(JSON.stringify({http:res.status,bodyRetained:body.includes(privateMarker),state:(await f.rows())[0]?.state}));
  assert.doesNotMatch(body,new RegExp(privateMarker));
});
test('local delete while details are in flight does not invalidate the connector or block other issues',async t=>{
  const source=new PassSource(3,1);
  source.withDetails=true;
  source.detailsByKind.comment=[comment];
  const f=await passFixture(t,source);
  let release!:()=>void;
  let entered=false;
  await f.start(()=>{
    source.before=async operation=>{
      if(operation==='comment' && !entered) {
        entered=true;
        await new Promise<void>(resolve=>{release=resolve;});
      }
    };
  });
  await until(async()=>entered||undefined,'details never started');
  const res=await f.request(f.admin,'/issues/SHOP-1','DELETE');
  t.diagnostic('delete HTTP '+res.status);
  release();
  assert.ok(res.ok);
  const outcome=await until(async()=>{
    const row=await f.passRow();
    if (row && !row.lease && (row.state==='authorization' || row.phase==='changes')) return row;
  },'no stable result after delete',10000);
  t.diagnostic(JSON.stringify({outcome,rows:await f.rows()}));
  assert.equal(outcome.phase,'changes');
});

test('unchanged issue counts still cause an audience check on the next scheduled reading',async t=>{
  const source=new PassSource(1);
  source.withDetails=true;
  source.detailsByKind.comment=[comment];
  const f=await passFixture(t,source);
  await f.start();
  await f.phase('changes');
  await imported(f);
  source.detailsByKind.comment=[{...comment,restricted:true}];
  await f.db.pool.query('UPDATE peer_project_passes SET next_audience_at=clock_timestamp()');
  await drain(f);
  assert.equal((await f.db.pool.query('SELECT FROM issue_comments WHERE body=$1',[privateMarker])).rowCount,0);
});

test('the idle timer rechecks stored comment IDs in a batch without an issue change',async t=>{
  const source=new PassSource(1);
  source.withDetails=true;
  const comments=Array.from({length:5},(_,i)=>({...comment,id:String(80+i)}));
  source.detailsByKind.comment=comments;
  let hidden='',requests=0;
  Object.assign(source,{publicComments:async(ids:string[])=>{
    if (hidden) {
      requests++;
      assert.deepEqual([...ids].sort(),comments.map(c=>c.id));
    }
    return new Set(ids.filter(id=>id!==hidden));
  }});
  const f=await passFixture(t,source);
  await f.start();await f.phase('changes');
  await until(async()=>(await f.db.pool.query("SELECT FROM peer_sync_items WHERE kind='comment'")).rowCount===5||undefined,'five imported comments');
  hidden=comments[2]!.id;
  const started=Date.now();
  await until(async()=>(await f.db.pool.query("SELECT FROM peer_sync_items WHERE kind='comment' AND remote_id=$1",[hidden])).rowCount===0||undefined,
    'scheduled batch must withdraw the closed comment',45_000);
  t.diagnostic('closed comment withdrawn in '+(Date.now()-started)+' ms; bulk reads '+requests);
  assert.equal(requests,1);
});

test('both mode with disabled detail exchange still withdraws restricted time and files without importing new records',async t=>{
  const source=new PassSource(1);
  source.withDetails=true;
  const time={kind:'worklog' as const,id:'61',created,updated:created,started:created,author:null,body:comment.body,restricted:false,seconds:90};
  const file={kind:'attachment' as const,id:'71',created,updated:created,author:null,name:'Receipt',size:3,mediaType:'text/plain'};
  source.detailsByKind={worklog:[time],attachment:[file]};
  const f=await passFixture(t,source);
  await f.start();await f.phase('changes');
  await until(async()=>(await f.db.pool.query('SELECT FROM peer_sync_items')).rowCount===2||undefined,'two saved receipts');
  await f.db.pool.query("UPDATE peer_project_passes SET direction='both'");
  source.detailsByKind={worklog:[{...time,restricted:true},{...time,id:'62'}],attachment:[{...file,restricted:true},{...file,id:'72'}]};
  source.changeItems=[{...old,worklogs:2,attachments:2,updated:newTime}];
  await drain(f);
  assert.equal((await f.db.pool.query('SELECT FROM peer_sync_items')).rowCount,0);
});

test('a source with a request for every thread compares a few whole issues a minute',async t=>{
  const source=new PassSource(4),sizes=[30,30,5,4];
  source.capabilities={...source.capabilities,costlyComments:true};
  source.issue=n=>({...sourceIssue(n),comments:sizes[n-1]!});
  t.mock.method(source,'details',async(_project:unknown,issue:{id:string},kind:string)=>{
    source.calls.push({operation:kind,cursor:issue.id});
    return {next:null,items:kind==='comment'?Array.from({length:sizes[Number(issue.id)-30001]!},(_,index)=>({...comment,id:issue.id+'-'+index})):[]};
  });
  const f=await passFixture(t,source);
  await f.start();
  const pass=await f.idle();
  await f.control('pause');
  await f.db.pool.query('UPDATE peer_project_passes SET next_audience_at=clock_timestamp(),audience_binding=NULL,audience_item=NULL');
  const turns:{issues:number;minutes:number}[]=[];
  await f.control('resume');
  for (let turn=0;turn<3;turn++) {
    const from=source.calls.length;
    await f.db.pool.query('UPDATE peer_project_passes SET next_audience_at=clock_timestamp(),ready_at=clock_timestamp()');
    const {minutes}=await until(async()=>(await f.db.pool.query<{minutes:number}>(`SELECT round(extract(epoch FROM next_audience_at-clock_timestamp())/60)::int AS minutes
      FROM peer_project_passes WHERE site_id=$1 AND lease IS NULL AND next_audience_at>clock_timestamp()`,[pass.site_id])).rows[0],'the comments were not compared');
    turns.push({issues:source.calls.slice(from).filter(call=>call.operation==='comment').length,minutes});
    if (minutes>1) break;
  }
  assert.equal(turns.reduce((sum,turn)=>sum+turn.issues,0),4);
  assert.deepEqual(turns.map(turn=>turn.minutes),[...turns.slice(1).map(()=>1),60]);
  assert.ok(turns.length>1 && turns.every(turn=>turn.issues<3),JSON.stringify(turns));
  assert.equal((await f.db.pool.query('SELECT FROM issue_comments')).rowCount,69);
});
