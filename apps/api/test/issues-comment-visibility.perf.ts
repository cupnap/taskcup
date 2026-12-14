import assert from 'node:assert/strict';
import {test} from 'node:test';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const tables = ['issues','issue_comments','query_documents','query_document_issue_rows','projects','users','project_members'];
const dataset:TestDataset = {name:'commentaudiences',sources:[__filename,...perfSources],async build(pool) {
  await disablePerfAutoAnalyze(pool,tables);
  const project = await seedPerfIssues(pool,'RELAY',200_000,{analyze:false});
  await pool.query(`INSERT INTO issue_comments(issue_id,author_id,body,visibility_kind,visibility_project_id)
    SELECT id,$2,CASE WHEN number%2=0 THEN 'Проверить ангар и подтвердить доступ к оборудованию.'
      ELSE 'Закрытая заявка на ремонт ангара после осмотра.' END,
      CASE WHEN number%2=0 THEN 'public' ELSE 'internal' END,
      CASE WHEN number%2<>0 THEN project_id END
    FROM issues WHERE project_id=$1 AND number%4<2`,[project.id,project.ownerId]);
}};

for (const mode of perfStatsModes()) test('comment audience search and work item reads meet p95 budgets on 200k issues ('+mode+')',async t => {
  const f = await issueFixture(t,undefined,dataset);
  const project = await perfProject(f.db.pool,'RELAY');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer'),($1,$3,'member')",[project.id,f.viewer.id,f.member.id]);
  await analyzePerfTables(f.db.pool,mode,tables);
  const search = (q:string) => '/query/search?'+new URLSearchParams({q:'project = RELAY AND '+q,limit:'50'});
  const workloads = [
    {name:'comment broad with ORDER BY',path:search('comment ~ "ангар" ORDER BY rank'),count:50_000,actor:f.viewer,budget:300},
    {name:'comment negation with ORDER BY',path:search('comment !~ "ангар" ORDER BY rank'),count:150_000,actor:f.viewer,budget:300},
    {name:'comment empty with ORDER BY',path:search('comment IS EMPTY ORDER BY rank'),count:150_000,actor:f.viewer,budget:300},
    {name:'text including internal notes',path:search('text ~ "ангар" ORDER BY rank'),count:100_000,actor:f.member,budget:300},
    {name:'project list',path:'/projects/'+project.id+'/issues?limit=50',actor:f.viewer,budget:300},
    {name:'work item card',path:'/issues/RELAY-200000',actor:f.viewer,budget:100},
  ];
  for (const load of workloads) await response(await f.request(load.actor,load.path),200);
  const failures:string[] = [];
  for (let run=1; run<=3; run++) {
    const samples = workloads.map(() => [] as number[]);
    for (let n=0; n<21; n++) for (const [index,load] of workloads.entries()) {
      const now = performance.now();
      const data = await response<{count?:number}>(await f.request(load.actor,load.path),200);
      samples[index]!.push(performance.now()-now);
      if (load.count !== undefined) assert.equal(data.count,load.count,load.name);
    }
    for (const [index,load] of workloads.entries()) {
      const ordered = samples[index]!.sort((a,b) => a-b);
      const p95 = ordered[Math.ceil(ordered.length*0.95)-1]!;
      const measurement = mode+' run '+run+' '+load.name+' p95 '+p95.toFixed(2)+' ms';
      console.log(measurement);
      if (p95 >= load.budget) failures.push(measurement);
    }
  }
  assert.deepEqual(failures,[]);
});
