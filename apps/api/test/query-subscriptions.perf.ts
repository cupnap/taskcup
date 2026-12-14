import assert from 'node:assert/strict';
import test from 'node:test';
import {QueryService} from '../src/modules/query';
import {issueFixture,response} from './issues-fixture';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,perfStatsModes} from './perf-stats';

const dataset = perfIssues('DEPOT',200_000);
const q = 'project = DEPOT AND rank > 0 ORDER BY rank ASC';
const measure = async (work:()=>Promise<unknown>) => {
  const start = performance.now();
  await work();
  return performance.now()-start;
};
const p95 = (samples:number[]) => samples.sort((a,b)=>a-b)[Math.ceil(samples.length*.95)-1]!;

for (const mode of perfStatsModes()) test('200k issues meet search, issue and subscription budgets ('+mode+')',async t=>{
  const f = await issueFixture(t,undefined,dataset);
  const project = await perfProject(f.db.pool,'DEPOT');
  assert.equal(project.lastNumber,200_000);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')",[project.id,f.viewer.id]);
  await analyzePerfTables(f.db.pool,mode,['issues','query_document_issue_rows','project_members','projects']);
  const actor = {id:f.viewer.id,sysadmin:false,sessionId:''};
  const service = f.app.get(QueryService);
  const cases = [
    {name:'Search',budget:300,work:async()=>{
      const page = await response<{items:unknown[];count:number}>(await f.request(f.viewer,'/query/search?'+new URLSearchParams({q,limit:'50'})),200);
      assert.equal(page.items.length,50);
      assert.equal(page.count,200_000);
    }},
    {name:'Issue card',budget:100,work:async()=>{
      const issue = await response<{key:string}>(await f.request(f.viewer,'/issues/DEPOT-1'),200);
      assert.equal(issue.key,'DEPOT-1');
    }},
    {name:'Subscription results',budget:300,work:async()=>{
      const digest = await f.db.transaction(({client})=>service.subscriptionPage(client,actor,q,['key','title','status']));
      assert.equal(digest.items.length,200);
      assert.equal(digest.items[0]?.key,'DEPOT-1');
    }},
  ];
  const violations:string[] = [];
  for (let run=1;run<=3;run++) {
    for (const scenario of cases) {
      for (let i=0;i<3;i++) await scenario.work();
      const samples:number[] = [];
      for (let i=0;i<20;i++) samples.push(await measure(scenario.work));
      const measured = p95(samples);
      console.log(mode,'run',run,scenario.name,'p95',measured.toFixed(2),'ms');
      if (measured>=scenario.budget) violations.push(scenario.name+' run '+run+' p95 '+measured.toFixed(2)+' ms');
    }
  }
  assert.deepEqual(violations,[]);
});
