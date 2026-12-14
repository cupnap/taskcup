import assert from 'node:assert/strict';
import test from 'node:test';
import type {Pool} from 'pg';
import type {QueryIssue} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import {issueFixture, response} from './issues-fixture';
import {perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const tables = ['issues','projects','project_categories','project_keys','project_members','query_document_issue_rows'];
const projects = ['FLEET','DEPOT','LOCAL'];
const warehouse = 'Арендованные склады';
const delivery = 'Региональные перевозки';
const dataset = {
  name:'tqlprojectcategory', sources:[__filename,...perfSources],
  async build(pool:Pool) {
    await disablePerfAutoAnalyze(pool,tables);
    const fleet = await seedPerfIssues(pool,projects[0],75_000,{analyze:false});
    const depot = await seedPerfIssues(pool,projects[1],75_000,{analyze:false});
    await seedPerfIssues(pool,projects[2],50_000,{analyze:false});
    await pool.query(`WITH categories AS (INSERT INTO project_categories(name) VALUES ($1),($2) RETURNING id,name)
      UPDATE projects p SET category_id=c.id FROM categories c WHERE (p.id=$3 AND c.name=$1) OR (p.id=$4 AND c.name=$2)`,
    [warehouse,delivery,fleet.id,depot.id]);
  },
};
const workloads = [
  {q:`category IN ("${warehouse}","${delivery}") ORDER BY category`,count:150_000,first:'FLEET-'},
  {q:`category != "${warehouse}" ORDER BY category`,count:75_000,first:'DEPOT-'},
  {q:'category IS EMPTY',count:50_000,first:'LOCAL-'},
  {q:`project = FLEET AND category = "${warehouse}" ORDER BY category`,count:75_000,first:'FLEET-'},
];

for (const mode of perfStatsModes()) {
  test('category filter, negation and sort over 200k issues ('+mode+')',async t => {
    const f = await issueFixture(t,undefined,dataset);
    await f.db.pool.query(
      "INSERT INTO project_members(project_id,user_id,role) SELECT id,$1,'viewer' FROM projects WHERE key=ANY($2::text[])",
      [f.outsider.id,projects],
    );
    await analyzePerfTables(f.db.pool,mode,tables);
    for (const {q,count,first} of workloads) {
      await t.test(q,async () => {
        const url = '/query/search?' + new URLSearchParams({q,limit:'50'});
        const sample = async () => {
          const start = performance.now();
          const result = await response<{count:number;items:QueryIssue[];nextCursor:string}>(await f.request(f.outsider,url),200);
          const duration = performance.now() - start;
          assert.equal(result.count,count);
          assert.equal(result.items.length,50);
          assert.ok(result.nextCursor);
          assert.ok(result.items[0]?.key.startsWith(first));
          return duration;
        };
        for (let warmup=0;warmup<3;warmup++) await sample();
        const p95: number[] = [];
        for (let run=1;run<=3;run++) {
          const samples:number[] = [];
          for (let target=5;samples.length<target;) {
            const duration = await sample();
            if (duration >= 300) target = 20;
            samples.push(duration);
          }
          samples.sort((a,b) => a-b);
          const measured = samples[Math.ceil(samples.length * .95) - 1]!;
          p95.push(measured);
          console.log(mode,'run',run,q,'HTTP p95',measured.toFixed(2),'ms');
        }
        assert.ok(Math.max(...p95) < 300,q + ' exceeded 300 ms');
      });
    }
  });
}
