import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {SourceFailure,type SourceCheckpoint,type SourceIssue,type SourceProject} from '../src/modules/peer-sync/project-source';
import {passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {response} from './issues-fixture';

test('disconnecting a completed transfer requires a fresh matching source inventory',async t=>{
  const f=await passFixture(t,new PassSource(1));
  await f.start();
  await f.phase('changes');
  const request=()=>f.request(f.admin,f.path+'/control','POST',{...f.selection,operation:'disconnect'});
  const mismatch=t.mock.method(f.source,'issues',async()=>({items:[sourceIssue(1),sourceIssue(2)],next:null,watermark:'new'}));
  const expectMismatch=async()=>{
    const result=await response<{error:{code:string;details:{source:number;transferred:number}}}>(await request(),409);
    assert.equal(result.error.code,'PROJECT_CUTOVER_MISMATCH');
    assert.deepEqual(result.error.details,{source:2,transferred:1});
  };
  await expectMismatch();
  assert.equal((await f.status())?.state,'running');
  await f.control('pause');
  await f.db.pool.query("UPDATE peer_project_passes SET phase='snapshot' WHERE source_site_id=$1",[f.site.id]);
  await expectMismatch();
  assert.equal((await f.status())?.state,'paused');
  mismatch.mock.restore();
  assert.equal((await request()).status,200);
  assert.equal((await f.status())?.state,'disconnected');
});

test('the check before disconnecting goes on from where the source refused to answer, and starts over when it is old',async t=>{
  const f=await passFixture(t,new PassSource(6));
  await f.start();
  await f.idle();
  const disconnect=()=>f.request(f.admin,f.path+'/control','POST',{...f.selection,operation:'disconnect'});
  let allowed=1;
  f.source.before=async operation=>{
    if (operation==='issues' && allowed--<=0) throw new SourceFailure('retry',60_000);
  };
  const read=async(expected:(string|null)[],pages:number)=>{
    const from=f.source.calls.length;
    allowed=pages;
    const reply=await disconnect();
    assert.deepEqual(f.source.calls.slice(from).filter(call=>call.operation==='issues').map(call=>call.cursor),expected);
    return reply;
  };
  assert.equal((await response<{error:{code:string}}>(await read([null,'2'],1),409)).error.code,'PROJECT_CUTOVER_PARTIAL');
  assert.equal((await response<{error:{code:string}}>(await read(['2'],0),503)).error.code,'PROJECT_SOURCE_UNAVAILABLE','nothing new was read');
  await f.db.pool.query("UPDATE peer_project_cutover_pages SET read_at=read_at-interval '2 hours'");
  assert.equal((await response<{error:{code:string}}>(await read([null,'2','4'],2),409)).error.code,'PROJECT_CUTOVER_PARTIAL');
  assert.equal((await read(['4'],1)).status,200);
  assert.equal((await f.status())?.state,'disconnected');
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_cutover_pages')).rowCount,0);
});

// A source that answers only so many requests before it refuses, and reports what changed since a watermark.
async function limitedSource(t:TestContext,count=6) {
  const f=await passFixture(t,new PassSource(count));
  await f.start();
  await f.idle();
  await f.control('pause');
  const state={allowed:Infinity,edited:[] as SourceIssue[],cursors:[] as SourceCheckpoint[]};
  t.mock.method(f.source,'changes',async(_project:SourceProject,cursor:SourceCheckpoint)=>{
    await f.source.before('changes',cursor.page);
    state.cursors.push(cursor);
    const start=Number(cursor.page??0);
    return {items:state.edited.slice(start,start+1),next:start+1<state.edited.length?String(start+1):null,watermark:'after-'+cursor.watermark};
  });
  f.source.before=async()=>{
    if (state.allowed--<=0) throw new SourceFailure('retry',60_000);
  };
  const disconnect=async(allowed:number)=>{
    state.allowed=allowed;
    state.cursors=[];
    const reply=await f.request(f.admin,f.path+'/control','POST',{...f.selection,operation:'disconnect'});
    return {http:reply.status,code:reply.ok?undefined:((await reply.json()) as {error:{code:string}}).error.code};
  };
  return {f,state,disconnect};
}
const partial={http:409,code:'PROJECT_CUTOVER_PARTIAL'},mismatch={http:409,code:'PROJECT_CUTOVER_MISMATCH'},done={http:200,code:undefined};

test('a check in one go reads no changes; an interrupted one reads them from its start and notices a new issue',async t=>{
  const {f,state,disconnect}=await limitedSource(t);
  assert.deepEqual(await disconnect(1),partial);
  state.edited=[sourceIssue(2),sourceIssue(7)];
  assert.deepEqual(await disconnect(Infinity),mismatch);
  assert.deepEqual(state.cursors,[{page:null,watermark:'checkpoint-1'},{page:'1',watermark:'checkpoint-1'}]);
  assert.equal((await f.status())?.state,'paused');
  state.edited=[];
  assert.deepEqual(await disconnect(Infinity),done);
  assert.deepEqual(state.cursors,[]);
});

test('an issue replaced in the source between two parts of a check stops the disconnect',async t=>{
  const {state,disconnect}=await limitedSource(t);
  assert.deepEqual(await disconnect(1),partial);
  state.edited=[{id:sourceIssue(1).id,key:'SHOP-1',availability:'unavailable'},sourceIssue(7)];
  assert.deepEqual(await disconnect(Infinity),mismatch);
});

test('changes read in parts are followed by those made meanwhile until nothing interrupts the check',async t=>{
  const {f,state,disconnect}=await limitedSource(t);
  assert.deepEqual(await disconnect(2),partial);
  state.edited=[sourceIssue(1),sourceIssue(2),sourceIssue(3)];
  assert.deepEqual(await disconnect(1),partial,'the last page');
  assert.deepEqual(await disconnect(1),partial,'the first changes');
  assert.deepEqual(await disconnect(0),{http:503,code:'PROJECT_SOURCE_UNAVAILABLE'});
  assert.deepEqual(await disconnect(2),partial,'the other changes');
  state.edited=[sourceIssue(7)];
  assert.deepEqual(await disconnect(1),mismatch);
  assert.deepEqual(state.cursors,[{page:null,watermark:'after-checkpoint-1'}]);
  state.edited=[];
  assert.deepEqual(await disconnect(Infinity),done);
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_cutover_pages')).rowCount,0);
});

test('a source without changes to read starts an interrupted check over',async t=>{
  const {f,disconnect}=await limitedSource(t);
  f.source.capabilities={...f.source.capabilities,changes:'rescan'};
  assert.deepEqual(await disconnect(1),{http:503,code:'PROJECT_SOURCE_UNAVAILABLE'});
  const from=f.source.calls.length;
  assert.deepEqual(await disconnect(Infinity),done);
  assert.deepEqual(f.source.calls.slice(from).map(call=>call.cursor),[null,'2','4']);
});
