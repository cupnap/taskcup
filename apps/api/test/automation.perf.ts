import assert from 'node:assert/strict';
import test from 'node:test';
import type {AutomationRule,AutomationRun,Issue,IssueSummary,Page} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {perfProject} from './perf-datasets';
import {analyzePerfTables,perfStatsModes} from './perf-stats';
import {fixture,tables} from './automation-perf-dataset';

for(const mode of perfStatsModes())test('automation lists, journal, manual actions and work item card on 200k tasks and runs ('+mode+')',async t=>{
  const f=await issueFixture(t,undefined,fixture);
  const p=await perfProject(f.db.pool,'ROUTES');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[p.id,f.admin.id]);
  await analyzePerfTables(f.db.pool,mode,tables);
  const project='/projects/'+p.id;
  const probes=[
    {name:'issue list',budget:300,read:async()=>{const data=await response<Page<IssueSummary>>(await f.request(f.admin,project+'/issues?limit=50'),200);
      assert.equal(data.items.length,50);}},
    {name:'rules',budget:300,read:async()=>{const rules=await response<Page<AutomationRule>>(await f.request(f.admin,project+'/automation/rules?limit=50'),200);
      assert.equal(rules.items.length,50);assert.ok(rules.nextCursor);}},
    {name:'journal',budget:300,read:async()=>{const runs=await response<Page<AutomationRun>>(await f.request(f.admin,project+'/automation/runs?limit=50'),200);
      assert.equal(runs.items.length,50);assert.ok(runs.items.every(r=>r.issueKey && r.trace[0]?.issueKey===r.issueKey));}},
    {name:'manual list',budget:100,read:async(index:number)=>{const rules=await response<Page<{id:string}>>(await f.request(f.admin,
      '/issues/ROUTES-'+(1+index*6007)+'/automation/rules?limit=50'),200);assert.equal(rules.items.length,50);}},
    {name:'card',budget:100,read:async(index:number)=>{const key='ROUTES-'+(1+index*6007);
      assert.equal((await response<Issue>(await f.request(f.admin,'/issues/'+key),200)).key,key);}},
  ];
  for(const {name,budget,read} of probes)await t.test(name,async t=>{
    for(let run=1;run<=3;run++){
      const times:number[]=[];
      for(let sample=0;sample<24;sample++){const start=performance.now();await read(sample);if(sample>=4)times.push(performance.now()-start);}
      const p95=times.sort((a,b)=>a-b)[18]!;
      t.diagnostic(`${mode} run ${run} ${name} p95 ${p95.toFixed(2)} ms`);
      assert.ok(p95<budget);
    }
  });
});
