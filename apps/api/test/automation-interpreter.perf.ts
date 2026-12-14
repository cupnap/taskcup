import assert from 'node:assert/strict';
import test from 'node:test';
import {QueryService} from '../src/modules/query';
import {createTestServer} from './harness';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,perfStatsModes} from './perf-stats';

const count=200_000;
const expression='NOT labels = "эксплуатация" ORDER BY priority DESC';
for (const mode of perfStatsModes()) test('automation evaluates scoped TQL conditions and broad branches on 200k issues ('+mode+')',async t=>{
  const server=await createTestServer(undefined,perfIssues('PERF',count));
  t.after(()=>server.close());
  const {db,app}=server;
  const p=await perfProject(db.pool,'PERF');
  assert.equal(p.lastNumber,count);
  await analyzePerfTables(db.pool,mode,['issues']);
  const actor={id:p.ownerId,sysadmin:false,sessionId:''};
  const {rows:issues}=await db.pool.query<{id:string}>('SELECT id FROM issues WHERE project_id=$1 AND number=ANY($2)',[p.id,
    Array.from({length:24},(_,i)=>1+i*7776)]);
  assert.equal(issues.length,24);
  const query=app.get(QueryService);
  for (let run=1;run<=3;run++) {
    const condition:number[]=[],branch:number[]=[],related:number[]=[];
    const candidates=issues.map(issue=>issue.id);
    for (const [index,issue] of issues.entries()) {
      let before=performance.now();
      const found=await db.transaction(tx=>query.matchingIssues(tx.client,actor,expression,[p.id],issue.id,1));
      assert.deepEqual(found,[issue.id]);
      if (index>=4) condition.push(performance.now()-before);
      before=performance.now();
      // Branch expansion must discover the 101st result before running any actions.
      const expanded=await db.transaction(tx=>query.matchingIssues(tx.client,actor,expression,[p.id],null,101));
      assert.equal(new Set(expanded).size,101);
      if (index>=4) branch.push(performance.now()-before);
      before=performance.now();
      const matches=await db.transaction(tx=>query.matchingIssues(tx.client,actor,expression,[p.id],null,candidates.length,undefined,false,candidates));
      assert.equal(matches.length,candidates.length);
      if (index>=4) related.push(performance.now()-before);
    }
    const p95=(times:number[])=>times.sort((a,b)=>a-b)[Math.ceil(times.length*.95)-1]!;
    t.diagnostic(`${mode} run ${run}: condition p95 ${p95(condition).toFixed(2)} ms, branch p95 ${p95(branch).toFixed(2)} ms, related p95 ${p95(related).toFixed(2)} ms`);
    assert.ok(p95(condition)<300 && p95(branch)<300 && p95(related)<300);
  }
});
