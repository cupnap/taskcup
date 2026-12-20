import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {writeRefused} from '../src/modules/peer-sync/providers/writeback-text';
import {Client} from 'pg';
import {sourceIssue} from './fixtures/project-sync-pass';
import {twoWay} from './fixtures/source-writeback';
import {until} from './fixtures/webhooks';

type F=Awaited<ReturnType<typeof twoWay>>;
const title='Сверено перед отключением';
const edit=(f:F)=>f.patch('/issues/SHOP-1',{title});
async function dispute(f:F) {
  const problem=(reason:string)=>until(async()=>(await f.status())!.problems.some(p=>p.reason===reason)||undefined,'no report of '+reason,20_000);
  f.source.failWrite=(_,patch)=>patch.title?writeRefused('title:rejected'):undefined;
  await edit(f);
  await problem('writeback-failed');
  await f.idle();
  const {id}=sourceIssue(1);
  f.source.remote.set(id,{...f.source.remote.get(id),title:'Отгрузка перенесена',updated:new Date().toISOString()});
  f.source.changeItems=[f.source.issue(1)];
  await f.wake();
  await problem('conflict');
  await f.idle();
}
const cases:Record<string,[number|undefined,(f:F)=>Promise<unknown>]>={
  'a synchronized issue':[undefined,async f=>{
    await edit(f);
    await until(()=>f.source.patches.length||undefined,'the edit was not sent');
  }],
  'an edit behind a Retry-After':[1,async f=>{
    f.source.failWrite=()=>new SourceFailure('retry',3_600_000);
    await edit(f);
    await until(()=>f.source.writes||undefined,'the edit was not tried');
  }],
  'an edit the source refused':[1,async f=>{
    f.source.failWrite=()=>new SourceFailure('write-denied');
    await edit(f);
    await until(async()=>(await f.status())!.problems.some(p=>p.reason==='write-denied')||undefined,'the edit was not refused');
  }],
  // The source refused the title, and then changed its own: the dispute is one unsent edit, with another edit of the issue or without.
  'a field in conflict':[1,dispute],
  'a field in conflict on a pause':[1,async f=>{
    await dispute(f);
    await f.control('pause');
  }],
  'a field in conflict next to another edit':[1,async f=>{
    await dispute(f);
    await f.control('pause');
    await f.describe('Пломбы проверены');
  }],
  'a conflict settled with the title of the source':[undefined,async f=>{
    await dispute(f);
    await f.control('pause');
    await f.patch('/issues/SHOP-1',{title:'Отгрузка перенесена'});
  }],
  'an edit made on a pause':[1,async f=>{
    await f.control('pause');
    await edit(f);
  }],
  'an edit of a field the source never takes':[undefined,f=>f.patch('/issues/SHOP-1',{labels:['срочно'],dueDate:'2031-03-01'})],
  'an edit of a field the source never takes on a pause':[undefined,async f=>{
    await f.control('pause');
    await f.patch('/issues/SHOP-1',{labels:['срочно'],dueDate:'2031-03-01'});
  }],
  'an edit taken back on a pause':[undefined,async f=>{
    const before=(await f.issueRow()).title;
    await f.control('pause');
    await edit(f);
    await f.patch('/issues/SHOP-1',{title:before});
  }],
  'an edit after writing was switched off':[undefined,async f=>{
    await f.control('disable-writeback');
    await edit(f);
  }],
};
// Closing an issue is not an edit, and an edit made before it still has not arrived.
const closings:Record<string,(f:F)=>Promise<Response>>={
  'closed by a security level':async f=>{
    const {rows:[level]}=await f.db.pool.query<{id:string}>(`INSERT INTO permission_levels(project_id,name,principals)
      VALUES($1,'Closed fixture',ARRAY['authenticated','role:admin']) RETURNING id`,[(await f.status())!.projectId]);
    return f.request(f.admin,'/issues/SHOP-1/security','PUT',{levelId:level!.id});
  },
  'archived':f=>f.request(f.admin,'/issues/SHOP-1/archive','POST',{}),
  'deleted':f=>f.request(f.admin,'/issues/SHOP-1','DELETE'),
};
for (const [name,close] of Object.entries(closings)) for (const paused of [false,true]) for (const edited of paused?[false,true]:[false])
  cases['an issue '+name+(paused?' on a pause':' while the pass runs')+(edited?' after an edit':' without an edit')]=[edited?1:undefined,async f=>{
    if (paused) await f.control('pause');
    if (edited) await edit(f);
    const res=await close(f);
    assert.ok(res.ok,res.status+' '+await res.text());
  }];
for (const [name,[expected,prepare]] of Object.entries(cases)) test('removal of a connection counts '+name+' and is not held by it',async t=>{
  const f=await twoWay(t,2);
  await f.idle();
  await prepare(f);
  await until(async()=>!(await f.passRow())?.lease||undefined,'the turn did not end');
  const {projectId}=(await f.status())!;
  const site='/projects/'+f.main.id+'/peer-sites/'+f.site.id;
  const preview=async()=>(await (await f.request(f.admin,site+'/removal')).json()) as {unsentIssues?:number;pending:object};
  if (!expected && (await f.passRow())?.state==='running') await f.idle();
  const {unsentIssues,pending}=await preview();
  assert.equal(unsentIssues,expected);
  assert.deepEqual(pending,{relations:0,files:0,details:0,history:0});
  const {rows:[{version}]}=await f.db.pool.query('SELECT version FROM peer_sites WHERE id=$1',[f.site.id]);
  assert.equal((await f.request(f.admin,site+'?version='+version,'DELETE')).status,204);
  assert.equal((await f.db.pool.query('SELECT FROM issues WHERE number=1 AND project_id=$1',[projectId])).rowCount,1);
});

test('the connection is controlled as usual while its unsent edits are counted',async t=>{
  const f=await twoWay(t,1);
  await f.idle();
  await f.control('pause');
  await edit(f);
  const real=Client.prototype.query as (...args:unknown[])=>unknown;
  let counting=false,finish=()=>{};
  const held=new Promise<void>(resolve=>{finish=resolve;});
  t.mock.method(Client.prototype,'query',function(this:Client,...args:unknown[]){
    const callback=args.at(-1);
    const run=()=>real.apply(this,args);
    if (counting || typeof args[0]!=='string' || !args[0].includes('array_agg(b.id) AS ids')) return run();
    counting=true;
    const waited=held.then(run);
    return typeof callback==='function'?undefined:waited;
  });
  const removal=f.request(f.admin,'/projects/'+f.main.id+'/peer-sites/'+f.site.id+'/removal');
  await until(()=>counting||undefined,'the count did not begin');
  const {rows}=await f.db.pool.query(`SELECT FROM peer_sites WHERE id=$1 FOR UPDATE SKIP LOCKED`,[f.site.id]);
  finish();
  assert.equal(rows.length,1,'the count holds the connection');
  assert.equal((await (await removal).json() as {unsentIssues?:number}).unsentIssues,1);
});
