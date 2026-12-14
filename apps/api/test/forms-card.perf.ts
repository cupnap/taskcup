import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue,IssueForm,Page} from '@taskcup/shared';
import {dataset,key,tables,total} from './forms-card-dataset';
import {issueFixture,response} from './issues-fixture';
import {perfProject} from './perf-datasets';
import {analyzePerfTables,perfStatsModes} from './perf-stats';

for (const mode of perfStatsModes()) test('issue list, card and form pages at 200k issues and 550k responses ('+mode+')',async t=>{
  const f=await issueFixture(t,undefined,dataset);
  const project=await perfProject(f.db.pool,key);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[project.id,f.viewer.id]);
  await analyzePerfTables(f.db.pool,mode,tables);
  const issueKey=key+'-'+total;
  const card='/issues/'+issueKey;
  const scenarios=[
    {name:'issue list',budget:300,async read() {
      const list=await response<Page<Issue>>(await f.request(f.viewer,'/projects/'+project.id+'/issues?limit=50'),200);
      assert.equal(list.items.length,50);
    }},
    {name:'issue card',budget:80,async read() {
      const item=await response<Issue>(await f.request(f.viewer,card),200);
      assert.equal(item.key,issueKey);
    }},
    {name:'form response page',budget:100,async read() {
      const list=await response<Page<IssueForm>>(await f.request(f.viewer,card+'/forms?limit=50'),200);
      assert.equal(list.items.length,50);
      assert.ok(list.nextCursor);
    }},
  ];
  const worst=scenarios.map(()=>0);
  for (let run=1;run<=3;run++) {
    const samples=scenarios.map(()=>[] as number[]);
    for (let i=0;i<25;i++) for (const [index,s] of scenarios.entries()) {
      const started=performance.now();
      await s.read();
      if (i>=5) samples[index]!.push(performance.now()-started);
    }
    for (const [index,s] of scenarios.entries()) {
      const times=samples[index]!.sort((a,b)=>a-b);
      const p95=times[Math.ceil(.95*times.length)-1]!;
      t.diagnostic(mode+' run '+run+' '+s.name+' p95 '+p95.toFixed(2)+' ms');
      worst[index]=Math.max(worst[index]!,p95);
    }
  }
  for (const [index,scenario] of scenarios.entries())
    assert.ok(worst[index]!<scenario.budget,scenario.name+' exceeded latency budget');
});
