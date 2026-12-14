import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { seedPerfIssues } from '../src/seed-perf';
import { issueFixture, response } from './issues-fixture';
import { perfProject, perfSources } from './perf-datasets';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';
import { seedGrowingBuilds } from './devops-growth-fixture';

const total = 200_000;
const linked = 50_000;
const projectKey = 'SHIPCI';
const tables = ['issues','projects','devops_records','devops_issue_links','devops_issue_evidence'] as const;
const counters = [
  'builds].all','builds].failing','builds].passing','deployments].all','deployments].deployed','deployments].production',
  'featureflags].all','vulnerabilities].all','vulnerabilities].open',
];

const dataset = {
  name:'devopssearch',
  sources:[__filename,require.resolve('./devops-growth-fixture'),...perfSources],
  async build(pool:Pool) {
    await disablePerfAutoAnalyze(pool,tables);
    const project = await seedPerfIssues(pool,projectKey,total,{analyze:false});
    await seedGrowingBuilds(pool,project.id,project.ownerId,linked);
    await pool.query(`WITH evidence AS (
      INSERT INTO devops_records(project_id,publisher_id,provider,pipeline_id,external_id,kind,revision,last_updated,status,environment_type,item)
      SELECT $1,$2,'generic','deliveries',batch::text,kind,1,now(),status,environment_type,
        jsonb_build_object('kind',kind,'displayName','Проверка маршрута '||batch)
      FROM generate_series(0,999) AS batch
      CROSS JOIN (VALUES ('deployment','successful','production'),
        ('flag',NULL,NULL),('vulnerability','open',NULL)) source(kind,status,environment_type)
      RETURNING id,external_id
    )
    INSERT INTO devops_issue_links(record_id,issue_id)
    SELECT d.id,i.id FROM (
      SELECT id,(number-1)/200 AS batch FROM issues WHERE project_id=$1 AND number%4=1
    ) i JOIN evidence d ON i.batch=d.external_id::int`,[project.id,project.ownerId]);
  },
};

async function measure(read:()=>Promise<void>, budget:number) {
  const samples:number[] = [];
  for (let warmup=0;warmup<3;warmup++) await read();
  for (let count=7;samples.length<count;) {
    const start = performance.now();
    await read();
    const elapsed = performance.now()-start;
    if (elapsed>=budget) count = 20;
    samples.push(elapsed);
  }
  return samples.sort((a,b)=>a-b)[Math.ceil(samples.length*.95)-1]!;
}

for (const mode of perfStatsModes()) test('DevOps TQL, project list and issue panel on 200,000 issues ('+mode+')',async t=>{
  const f = await issueFixture(t,undefined,dataset);
  const project = await perfProject(f.db.pool,projectKey);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[project.id,f.member.id]);
  await analyzePerfTables(f.db.pool,mode,tables);
  for (const name of counters) await t.test(name,async sub=>{
    const field = 'development['+name;
    const routes = [
      [field+' > 0 ORDER BY '+field,linked],
      [field+' != 1',name==='builds].all' || name==='builds].failing' ? total : total-linked],
    ] as const;
    for (const [predicate,count] of routes) {
      const q = 'project = '+projectKey+' AND '+predicate;
      const samples:number[] = [];
      for (let run=1;run<=3;run++) {
        const p95 = await measure(async ()=>{
          const result = await response<{count:number;items:unknown[];nextCursor:string}>(
            await f.request(f.member,'/query/search?'+new URLSearchParams({q})),200);
          assert.equal(result.count,count);
          assert.equal(result.items.length,50);
          assert.ok(result.nextCursor);
        },300);
        samples.push(p95);
        sub.diagnostic(mode+' '+q+' run '+run+' HTTP p95 '+p95.toFixed(2)+' ms');
      }
      assert.ok(Math.max(...samples)<300,q+' p95 scope');
    }
  });
  for (const [endpoint,budget,items] of [
    ['/projects/'+project.id+'/devops?kind=build',300,50],
    ['/projects/'+project.id+'/devops',300,50],
    ['/projects/'+project.id+'/devops?kind=deployment',300,50],
    ['/issues/'+projectKey+'-1/devops',100,15],
  ] as const) await t.test(endpoint,async sub=>{
    for (let run=1;run<=3;run++) {
      const p95 = await measure(async ()=>{
        const result = await response<{items:unknown[]}>(await f.request(f.member,endpoint),200);
        assert.equal(result.items.length,items);
      },budget);
      sub.diagnostic(mode+' '+endpoint+' run '+run+' HTTP p95 '+p95.toFixed(2)+' ms');
      assert.ok(p95<budget);
    }
  });
});
