import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {DetailedSource,prepared,ordered,recover,bodies,windows,elapse} from './fixtures/project-recovery';

const later='2025-02-01T10:00:00.000Z';

const reasons={
  retry:undefined,authorization:undefined,'invalid-response':undefined,'invalid-cursor':undefined,
  unavailable:undefined,'restricted-attachment':undefined,'incomplete-search':undefined,'write-denied':undefined,
} satisfies Record<SourceFailure['reason'],undefined>;

for (const reason of [...Object.keys(reasons) as SourceFailure['reason'][],'Retry-After','deadline'] as const)
  test('a page that keeps failing waits apart from the others and is never dropped: '+reason,async t=>{
    const source=new DetailedSource(6,6);
    const f=await prepared(t,source,{comments:1});
    const ids=await ordered(f);
    source.broken=ids[0]!;
    source.fail=()=>reason==='Retry-After'?new SourceFailure('retry',60_000)
      :reason==='deadline'?new DOMException('The operation timed out','TimeoutError') as never:new SourceFailure(reason);
    source.calls=[];
    const attempts=()=>source.calls.filter(c=>c.operation==='comment:'+source.broken).length;
    await recover(f);
    await elapse(f,0.5,12);
    assert.deepEqual(await bodies(f),ids.slice(1).map(id=>'Box '+id).sort());
    // The issue itself is there, so the token has no access to its comments: that is asked for once a day.
    const refused=reason==='unavailable';
    if (refused) assert.equal(attempts(),1);
    else assert.ok(attempts()>=3 && attempts()<=5,'six minutes allow a few attempts, not a constant load: '+attempts());
    const status=await f.status();
    assert.equal(status?.state,'running');
    assert.equal(status?.recoveryRemaining,undefined,'a page that waits apart does not hold the progress');
    const expected=refused?'details-refused':source.fail() instanceof SourceFailure?source.fail().reason:'retry';
    assert.ok(status?.problems.some(p=>p.reason===expected),JSON.stringify(status?.problems));
    await elapse(f,24*60,3);
    assert.ok(attempts()<=8,'a day later the page is still tried rarely: '+attempts());

    source.broken='';
    await elapse(f,24*60);
    await elapse(f,0.5);
    assert.deepEqual(await bodies(f),ids.map(id=>'Box '+id).sort());
    assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
    const transient=['details-refused','unavailable','retry','authorization','invalid-cursor','invalid-response'];
    assert.deepEqual((await f.status())?.problems.filter(p=>transient.includes(p.reason)),[]);
  });

test('an expired cursor restarts the reading of a long discussion',async t=>{
  const source=new DetailedSource(1);
  const f=await prepared(t,source,{comments:6});
  let expired=true;
  source.details=async(_project,_issue,kind,page)=>{
    if (kind!=='comment') return {items:[],next:null};
    if (page==='3' && expired) {expired=false;throw new SourceFailure('invalid-cursor');}
    if (page==='3') throw new SourceFailure('invalid-cursor');
    const tokens=expired?['a','b','3']:['c','d','e','f','g'],index=page===null?0:tokens.indexOf(page)+1;
    return {items:[{id:'4-'+index,kind:'comment',body:{text:'Box '+index,warnings:[]},created:later,updated:later,author:null,restricted:false}],
      next:tokens[index]??null};
  };
  await recover(f);
  await elapse(f,1,4);
  assert.deepEqual(await bodies(f),['Box 0','Box 1','Box 2','Box 3','Box 4','Box 5']);
});

const page=(id:string,next:string|null)=>({next,
  items:[{id,kind:'comment' as const,body:{text:id,warnings:[]},created:later,updated:later,author:null,restricted:false}]});
const chain=(tokens:Record<string,string|null>)=>async(_project:unknown,_issue:unknown,_kind:unknown,cursor:string|null)=>
  page('after '+(cursor??'start'),tokens[cursor??'']!);

test('a cursor that leads back to itself restarts the reading',async t=>{
  const source=new DetailedSource(1);
  const f=await prepared(t,source,{comments:2});
  let first=true;
  source.details=async(project,issue,kind,cursor)=>{
    const looped=first || cursor==='expired';
    first=false;
    return chain(looped?{'':'expired',expired:'expired'}:{'':'fresh',fresh:null})(project,issue,kind,cursor);
  };
  await recover(f);
  await elapse(f,1,2);
  assert.deepEqual(await bodies(f),['after expired','after fresh','after start']);
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
  assert.ok(!(await f.status())?.problems.some(p=>p.reason==='invalid-cursor'));
});

for (const [title,tokens] of Object.entries<Record<string,string|null>>({
  'one page':{'':'a',a:'a'},'three pages':{'':'a',a:'b',b:'c',c:'d',d:'b'},
})) test('a discussion whose cursors always loop over '+title+' keeps what was read and yields to the other issues',async t=>{
  const source=new DetailedSource(3,3);
  const f=await prepared(t,source,{comments:1});
  const [looped]=await ordered(f);
  const details=source.details.bind(source),read=chain(tokens);
  source.details=async(...args)=>{
    const result=await details(...args);
    return args[1].id===looped && args[2]==='comment'?read(...args):result;
  };
  await recover(f);
  await elapse(f,0.5,8);
  assert.equal((await bodies(f)).length,Object.keys(tokens).length+2);
  assert.ok((await f.status())?.problems.some(p=>p.reason==='invalid-cursor'));
  source.calls=[];
  await elapse(f,24*60,2);
  assert.ok(source.calls.filter(c=>c.operation==='comment:'+looped).length<=2*8,'a looped discussion is read again only rarely');
});

for (const queue of ['live','recovery']) test(queue+' continues past a refused file to the next page and issue',async t=>{
  const source=new DetailedSource(3,3);
  source.comments=false;
  const f=await prepared(t,source,{attachments:2});
  const ids=await ordered(f);
  source.files={[ids[0]!]:['closed','open'],[ids[1]!]:['second'],[ids[2]!]:['third']};
  source.brokenFile='closed';
  if (queue==='live') {
    source.ready=true;
    source.changeItems=ids.map(id=>({...source.issue(Number(id)-30000),updated:later}));
    await f.wake();
    await f.idle();
    source.changeItems=[];
  } else await recover(f);
  await f.idle();
  await windows(f,8);
  assert.deepEqual((await f.db.pool.query('SELECT name FROM issue_attachments ORDER BY name')).rows.map(r=>r.name),
    ['open.txt','second.txt','third.txt']);
  assert.ok((await f.status())?.problems.some(p=>p.reason==='restricted-attachment'));
  assert.equal((await f.status())?.recoveryRemaining,undefined);
});

test('archived issues leave recovery and receive details when reopened',async t=>{
  const f=await prepared(t,new DetailedSource(3,3),{comments:1});
  await f.db.pool.query('UPDATE issues SET archived_at=now() WHERE number=1 AND id IN (SELECT issue_id FROM peer_sync_bindings)');
  await recover(f);
  await f.idle();
  await windows(f,5);
  assert.equal((await bodies(f)).length,2);
  assert.equal((await f.status())?.recoveryRemaining??0,0);
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
  await f.db.pool.query('UPDATE issues SET archived_at=NULL WHERE number=1 AND id IN (SELECT issue_id FROM peer_sync_bindings)');
  await windows(f,2);
  assert.equal((await bodies(f)).length,3);
});
