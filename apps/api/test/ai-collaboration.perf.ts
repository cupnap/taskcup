import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import type {AiJob} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,perfStatsModes} from './perf-stats';

const p95=(times:number[])=>times.sort((a,b)=>a-b)[Math.ceil(times.length*0.95)-1]!;
const dataset=perfIssues('AIWORK',200_000);

for (const stats of perfStatsModes()) test('Chat enqueue and project insights snapshot on 200k issues ('+stats+')',async t=>{
  const f=await issueFixture(t,undefined,dataset);
  const project=await perfProject(f.db.pool,'AIWORK');
  assert.equal(project.lastNumber,200_000);
  await analyzePerfTables(f.db.pool,stats,['issues','projects','issue_remote_links','vcs_items','vcs_issue_links']);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.admin,'/admin/ai','PUT',{
    version:1,enabled:true,features:['chat','projectInsights'],monthlyUserCredits:1000,monthlySiteCredits:100000,
    provider:'openai',endpoint:'http://ai-fixture:8058/perf-'+randomUUID()+'/v1',model:'taskcup-demo',embeddingModel:null,
  }),200);
  const makeReader=async (name:string)=>{
    const reader=await f.user(name);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[project.id,reader.id]);
    return reader;
  };
  const analyst=await makeReader('Сотрудник отдела логистики');
  const insight={feature:'projectInsights',projectId:project.id,language:'ru'};
  const ready=await response<AiJob>(await f.request(analyst,'/ai/jobs','POST',insight),202);
  const read=()=>f.request(analyst,'/ai/jobs/'+ready.id).then(res=>response<AiJob>(res,200));
  let snapshot=await read();
  for (let attempt=0;attempt<120 && ['queued','running'].includes(snapshot.status);attempt++) {
    await wait(100);
    snapshot=await read();
  }
  assert.equal(snapshot.status,'succeeded',JSON.stringify(snapshot));
  assert.equal(snapshot.output?.feature,'projectInsights');
  assert.ok(snapshot.output.generatedAt);
  for (let run=1;run<=3;run++) {
    const chat:number[]=[],miss:number[]=[],insights:number[]=[],poll:number[]=[];
    for (let sample=0;sample<23;sample++) {
      const reader=await makeReader('Оператор '+run+'-'+sample);
      let s=performance.now();
      await response(await f.request(reader,'/ai/chat','POST',{prompt:'Что с накладную по складу?',projectId:project.id}),202);
      const a=performance.now()-s;
      s=performance.now();
      await response(await f.request(reader,'/ai/chat','POST',{prompt:'несуществующийтермин кроме',projectId:project.id}),202);
      const b=performance.now()-s;
      s=performance.now();
      await response(await f.request(reader,'/ai/jobs','POST',insight),202);
      const c=performance.now()-s;
      s=performance.now();
      const result=await read();
      const d=performance.now()-s;
      assert.deepEqual(result,snapshot);
      if (sample>=3) {chat.push(a);miss.push(b);insights.push(c);poll.push(d);}
    }
    const results=[p95(chat),p95(miss),p95(insights),p95(poll)];
    t.diagnostic(stats+' run '+run+' chat ask p95 '+results[0]!.toFixed(1)+' ms, chat ask no-match p95 '+results[1]!.toFixed(1)+
      ' ms, insights enqueue p95 '+results[2]!.toFixed(1)+' ms, insights snapshot read p95 '+results[3]!.toFixed(1)+' ms');
    assert.ok(results.every(time=>time<=300),'One or more requests exceeded 300 ms');
  }
});
