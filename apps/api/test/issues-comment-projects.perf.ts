import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const tables=['projects','project_members','issues','issue_comments','query_documents'];

for (const mode of perfStatsModes()) test('TQL comment search with 2002 projects and one restricted thread ('+mode+')',async t=>{
  const f=await issueFixture(t);
  await disablePerfAutoAnalyze(f.db.pool,tables);
  await f.project('DEPOT');
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Осмотр ангара'}),201);
  await f.db.pool.query(`WITH p AS (
    INSERT INTO projects(key,name,lead_id) SELECT 'PX'||n,'Проект '||n,$1 FROM generate_series(1,2000) n RETURNING id
  ) INSERT INTO project_members SELECT p.id,$2,'member' FROM p`,[f.admin.id,f.viewer.id]);
  await f.db.pool.query(`INSERT INTO issue_comments(issue_id,author_id,body,visibility_kind,visibility_project_id)
    VALUES ($1,$2,'Проверить подрядчика','internal',$3),($1,$2,'Подготовить отчёт','public',NULL)`,[issue.id,f.member.id,f.main.id]);
  await analyzePerfTables(f.db.pool,mode,tables);
  const loads=[
    {q:'comment IS EMPTY',count:0,actor:f.viewer},
    {q:'comment ~ "подрядчик"',count:0,actor:f.viewer},
    {q:'comment ~ "подрядчик"',count:1,actor:f.member},
    {q:'text ~ "подрядчик"',count:0,actor:f.viewer},
  ];
  for (const {q,count,actor} of loads) {
    const path='/query/search?'+new URLSearchParams({q});
    async function sample() {
      const start=performance.now();
      const data=await response<{count:number}>(await f.request(actor,path),200);
      assert.equal(data.count,count);
      return performance.now()-start;
    }
    await sample();
    for (let run=1;run<=3;run++) {
      const samples=[];
      for (let i=0;i<21;i++) samples.push(await sample());
      const p95=samples.sort((a,b)=>a-b)[19]!;
      const label=mode+' run '+run+' '+q+' count='+count+' p95 '+p95.toFixed(2)+' ms';
      console.log(label);
      assert.ok(p95<300,label);
    }
  }
});
