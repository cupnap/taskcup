import assert from 'node:assert/strict';
import test from 'node:test';
import {AccessService} from '../src/core';
import {FilterSubscriptionMail} from '../src/modules/query/subscription-mail';
import {subscriptionActor} from '../src/modules/query/subscriptions';
import {issueFixture,response} from './issues-fixture';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,perfStatsModes} from './perf-stats';

const dataset = perfIssues('DEPOT',200_000);
const p95 = (samples:number[]) => samples.sort((a,b)=>a-b)[Math.ceil(samples.length*.95)-1]!;

for (const mode of perfStatsModes()) test('full digest render on 200k issues ('+mode+')',async t=>{
  const f = await issueFixture(t,undefined,dataset);
  const project = await perfProject(f.db.pool,'DEPOT');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')",[project.id,f.viewer.id]);
  await analyzePerfTables(f.db.pool,mode,['issues','query_document_issue_rows','project_members','projects']);
  const cases:Record<string,string> = {
    rank:'project = DEPOT AND rank > 0 ORDER BY rank ASC',
    updated:'project = DEPOT ORDER BY updated DESC',
    text:'project = DEPOT AND text ~ "накладная" ORDER BY created DESC',
  };
  const mail = f.app.get(FilterSubscriptionMail) as unknown as {render:(p:unknown,r:string,c:unknown)=>Promise<{text:string}|undefined>};
  const access = f.app.get(AccessService);
  const person = await subscriptionActor(f.db.pool,f.viewer.id);
  for (const [name,q] of Object.entries(cases)) {
    const filter = await response<{id:string}>(await f.request(f.viewer,'/query/filters','POST',{name:'perf '+name,q,columns:['key','title','status','assignee','updatedAt']}),201);
    const sub = await response<{id:string;version:number}>(await f.request(f.viewer,'/query/filters/'+filter.id+'/subscriptions','POST',
      {recipient:{kind:'personal'},schedule:{kind:'daily',time:'08:00',timeZone:'Europe/Athens'},onlyWhenResults:false}),201);
    const {runId} = await response<{runId:string}>(await f.request(f.viewer,'/query/filters/'+filter.id+'/subscriptions/'+sub.id+'/run','POST',{version:sub.version}),202);
    const work = () => f.db.transaction(async ({client}) => {
      await access.lockPermissionChanges(client,'shared');
      return mail.render({...person,sessionId:''},runId,client);
    });
    const first = await work();
    assert.equal(first?.text.split('\n').filter(line=>line.startsWith('DEPOT-')).length,200);
    for (let run=1;run<=3;run++) {
      for (let i=0;i<3;i++) await work();
      const samples:number[] = [];
      for (let i=0;i<20;i++) { const s=performance.now(); await work(); samples.push(performance.now()-s); }
      const measured = p95(samples);
      console.log(mode,'run',run,name,'full render p95',measured.toFixed(2),'ms');
      assert.ok(measured<300,name+' digest p95 '+measured.toFixed(2)+' ms exceeds 300 ms');
    }
  }
});
