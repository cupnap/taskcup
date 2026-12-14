import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {sessionCookie,tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

async function measure(url:string,headers:HeadersInit) {
  const samples:number[] = [];
  for (let iteration=0;iteration<25;iteration++) {
    const start = performance.now();
    const result = await fetch(url,{headers});
    assert.equal(result.status,200,url);
    await result.json();
    if (iteration>=5) samples.push(performance.now()-start);
  }
  return samples.sort((a,b)=>a-b).at(-2)!;
}

for (const mode of perfStatsModes()) test('nested group grants keep a 200,000-issue workload within its HTTP budgets ('+mode+')',async t=>{
  for (let run=1;run<=3;run++) await t.test('run '+run,async sample=>{
    const server = await createTestServer(undefined,perfIssues('NEST',200_000));
    try {
      const {db,base} = server;
      const project = await perfProject(db.pool,'NEST');
      const tables = ['issues','permission_group_members','permission_assignments','directory_sync_group_closure'];
      await disablePerfAutoAnalyze(db.pool,tables);
      const {rows:[person]} = await db.pool.query<{id:string}>(`
        INSERT INTO users(name,email) VALUES('Маргарита Егорова','nested@example.test') RETURNING id`);
      const {rows:groups} = await db.pool.query<{id:string}>(
        "INSERT INTO permission_groups(name) VALUES('Инженеры'),('Поддержка'),('Дежурные') RETURNING id");
      const [root,branch,leaf] = groups.map(group=>group.id);
      await db.pool.query('INSERT INTO directory_sync_group_edges VALUES($1,$2),($2,$3)',[root,branch,leaf]);
      await db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[leaf,person!.id]);
      await db.pool.query("INSERT INTO permission_assignments(project_id,role_id,group_id) VALUES($1,'viewer',$2)",[project.id,root]);
      const secret = randomBytes(32).toString('hex');
      await db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
        [person!.id,tokenHash(secret)]);
      await analyzePerfTables(db.pool,mode,tables);
      const headers = {cookie:sessionCookie+'='+secret};
      const firstPage = await fetch(base+'/projects/'+project.id+'/issues?limit=50',{headers});
      assert.equal(firstPage.status,200);
      assert.equal((await firstPage.json()).items.length,50);
      const query = new URLSearchParams({q:'project = NEST ORDER BY key DESC',limit:'50'});
      const list = await measure(base+'/projects/'+project.id+'/issues?limit=50',headers);
      const card = await measure(base+'/issues/NEST-78291',headers);
      const search = await measure(base+'/query/search?'+query,headers);
      sample.diagnostic(`200,000 issues · list ${list.toFixed(1)} ms · card ${card.toFixed(1)} ms · TQL ${search.toFixed(1)} ms p95`);
      assert.ok(list<300 && search<300 && card<100);
    } finally {
      await server.close();
    }
  });
});
