import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {person,pullFixture} from './directory-sync-review-fixture';
import {response} from './issues-fixture';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const userCount = 20_000;
const groupCount = 3_000;
const users = Array.from({length:userCount},(_,index)=>person(index));
const groups = Array.from({length:groupCount},(_,index)=>({
  externalId:'g'+index,name:'Группа синхронизации '+index,
  members:[
    ...Array.from({length:10},(_,member)=>({type:'User' as const,externalId:'u'+((index*10+member)%userCount)})),
    ...(index%20!==19?[{type:'Group' as const,externalId:'g'+(index+1)}]:[]),
  ],
}));

for (const mode of perfStatsModes()) test('20,000 users and 3,000 nested groups under concurrent permission edits ('+mode+')',async t=>{
  for (let run=1;run<=3;run++) await t.test('run '+run,async sample=>{
    const f = await pullFixture(sample,100);
    const tables = ['users','permission_groups','permission_group_members','directory_sync_group_edges','directory_sync_group_closure',
      'directory_sync_users','directory_sync_groups','directory_sync_stage'];
    await disablePerfAutoAnalyze(f.db.pool,tables);
    const {rows:[a,b]} = await f.db.pool.query<{id:string}>(`INSERT INTO permission_groups(name) VALUES
      ('Локальная поддержка'),('Дежурная смена') RETURNING id`);
    const path = '/directory-sync/groups/'+a!.id+'/children/'+b!.id;
    const started = performance.now();
    const id = await f.enqueue({users,groups});
    for (let spin=0;;spin++) {
      const state = await f.runState(id);
      if (state.status==='running' && state.created>0) break;
      assert.ok(spin<250 && ['queued','running'].includes(state.status),JSON.stringify(state));
      await wait(20);
    }
    await analyzePerfTables(f.db.pool,mode,tables);
    const samples:number[] = [];
    let retained = false;
    let usersAnalyzed = false;
    for (;;) {
      const state = await f.runState(id);
      if (state.status!=='running') break;
      if (!usersAnalyzed && state.created===userCount) {
        await analyzePerfTables(f.db.pool,mode,tables);
        usersAnalyzed = true;
      }
      const before = performance.now();
      await response(await f.request(f.admin,path,retained?'DELETE':'PUT'),204);
      samples.push(performance.now()-before);
      retained = !retained;
      await wait(20);
    }
    const applied = await f.waitRun(id,120000);
    assert.equal(applied.status,'succeeded',JSON.stringify(applied));
    assert.equal(applied.created,userCount);
    const {rows:[count]} = await f.db.pool.query<{groups:number;edges:number}>(`SELECT
      (SELECT count(*)::int FROM directory_sync_groups WHERE source_id=$1) AS groups,
      (SELECT count(*)::int FROM directory_sync_group_edges e JOIN directory_sync_groups g ON g.group_id=e.parent_id
         WHERE g.source_id=$1) AS edges`,[f.sourceId]);
    assert.deepEqual(count,{groups:groupCount,edges:2850});
    assert.ok(samples.length>=20,'expected concurrent permission edits, received '+samples.length);
    samples.sort((a,b)=>a-b);
    const p95 = samples[Math.ceil(samples.length*0.95)-1]!;
    sample.diagnostic(mode+' · '+samples.length+' permission edits · p95 '+p95.toFixed(1)+' ms · sync '+((performance.now()-started)/1000).toFixed(1)+' s');
    assert.ok(p95<300,'permissions edit p95 exceeded 300 ms');
  });
});
