import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {test} from 'node:test';
import {migrate} from '../src/migrate';
import {createTestServer} from './harness';
import {DetailedSource,bodies,elapse,prepared,recover,upgrade,windows} from './fixtures/project-recovery';
import {created} from './fixtures/project-sync-pass';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {until} from './fixtures/webhooks';

const migration='4601_peer_sync_detail_recovery.sql';

test('detail recovery migrates from the released schema while the previous release serves traffic',async t=>{
  const released=(await readFile(resolve(__dirname,'../../../docker/migration-released.txt'),'utf8')).split('\n').filter(line=>line.endsWith('.sql'))
    .map(path=>path.split('/').at(-1)!);
  const f=await createTestServer(undefined,undefined,'4601',async pool=>{
    const names=async()=>(await pool.query<{name:string}>('SELECT name FROM taskcup_migrations')).rows.map(r=>r.name);
    const before=new Set(await names());
    assert.deepEqual(released.filter(name=>!before.has(name)),[]);
    await pool.query("INSERT INTO cluster_nodes(release,state) VALUES('scheduler-leases','ready')");
    await migrate(pool,undefined,{rolling:true});
    assert.ok((await names()).includes(migration));
    await pool.query('DELETE FROM cluster_nodes');
  });
  t.after(()=>f.close());
});

// The worker of the previous release saves its position without saying that it also read the details.
const previous:Record<string,[string,object]>={
  'a list of changes':['changes',{page:null,watermark:'checkpoint-2'}],
  'the middle of a snapshot':['snapshot',{page:'2',watermark:'checkpoint-1',snapshotPage:1}],
  'the start of a snapshot':['snapshot',{page:null,watermark:null}],
};
for (const [title,[phase,checkpoint]] of Object.entries(previous)) test('recovery rereads what a replica of the previous release took over at '+title,async t=>{
  const f=await prepared(t,new DetailedSource(4,2),{comments:1});
  await f.control('pause');
  await f.db.pool.query('UPDATE peer_project_passes SET phase=$1,checkpoint=$2,wrote_back=true',[phase,checkpoint]);
  f.source.ready=true;
  await f.control('resume');
  await f.idle();
  await elapse(f,0.5,2);
  assert.equal((await bodies(f)).length,4);
  f.source.calls=[];
  await elapse(f,0.5,3);
  assert.deepEqual(f.source.calls.filter(c=>c.operation!=='changes'),[],'one reading is enough');
});

const forget="UPDATE peer_project_passes SET checkpoint=checkpoint-'details'";
test('recovery waits until the last replica of the previous release is gone, and then reads once',async t=>{
  const f=await prepared(t,new DetailedSource(4,2),{comments:1});
  await f.db.pool.query("INSERT INTO cluster_nodes(release,state,seen_at) VALUES('1.3.0','ready',now()+interval '1 hour')");
  await f.control('pause');
  await f.db.pool.query(await upgrade());
  f.source.ready=true;
  f.source.calls=[];
  await f.control('resume');
  await f.idle();
  for (let poll=0;poll<4;poll++) {
    await elapse(f,0.5);
    await f.db.pool.query(forget);
  }
  assert.deepEqual(f.source.calls.filter(c=>c.operation!=='changes'),[],'a poll of the previous release starts the reading anew');
  await f.db.pool.query("UPDATE cluster_nodes SET seen_at=now()-interval '1 minute' WHERE release='1.3.0'");
  await elapse(f,0.5,4);
  assert.equal((await bodies(f)).length,4);
  assert.equal(f.source.calls.filter(c=>c.operation==='issues').length,2,'one snapshot of two pages');
});

test('a discussion half read before a rollback is read from its start after it',async t=>{
  const source=new DetailedSource(1);
  const f=await prepared(t,source,{comments:2});
  const comment=(id:string,text:string)=>({id,kind:'comment' as const,body:{text,warnings:[]},created,updated:created,author:null,restricted:false});
  const read:string[]=[];
  let first='Принято',limited=true;
  source.details=async(_project,_issue,_kind,page)=>{
    read.push(page??'start');
    if (page===null) return {items:[comment('one',first)],next:'second'};
    if (limited) throw new SourceFailure('retry',60_000);
    return {items:[comment('two','Сверено')],next:null};
  };
  await recover(f);
  await until(async()=>(await f.status())?.sourceRetryAt,'the second page was not limited');
  assert.deepEqual(await bodies(f),['Принято']);
  first='Принято с расхождением';
  limited=false;
  await f.db.pool.query(forget);
  await elapse(f,2);
  await windows(f,3);
  assert.deepEqual(await bodies(f),['Принято с расхождением','Сверено']);
  assert.equal(read.at(-2),'start');
  assert.equal((await f.db.pool.query('SELECT FROM peer_project_recovery_pages')).rowCount,0);
});
