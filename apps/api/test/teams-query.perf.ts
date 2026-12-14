import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import test from 'node:test';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';
import {issueCount, seedCoreFields, teamNames} from './query-registry-perf-fixture';

const statTables = ['issues','projects','issue_types','teams','team_members','users','project_members'] as const;
const dataset: TestDataset = {
  name: 'teamsquery',
  sources: [__filename, resolve(__dirname, 'query-registry-perf-fixture.ts'), ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool,statTables);
    const project = await seedPerfIssues(pool,'FLEET',0,{analyze:false});
    const {rows:[second]} = await pool.query<{id:string}>(
      "INSERT INTO users(name,email) VALUES('Помощник Курьера','dispatcher@example.test') RETURNING id");
    await seedCoreFields(pool,project.id,project.ownerId,second!.id);
  },
};

const oneThird = Math.floor(issueCount/3);
const part = issueCount/4;
const team = JSON.stringify(teamNames[0]);
const cases = [
  ['hierarchyLevel = 2 ORDER BY hierarchyLevel DESC', oneThird],
  ['hierarchyLevel != 2 ORDER BY hierarchyLevel ASC', issueCount-oneThird],
  ['team = ' + team + ' ORDER BY team ASC', part],
  ['team != ' + team + ' ORDER BY team DESC', 2*part],
] as const;

for (const mode of perfStatsModes()) {
  test('Hierarchy and team queries complete in 300 ms on 200k issues (' + mode + ')', async t => {
    const f = await issueFixture(t,undefined,dataset);
    await f.db.pool.query(
      "INSERT INTO project_members(project_id,user_id,role) SELECT id,$1,'viewer' FROM projects WHERE key='FLEET'", [f.viewer.id]);
    await analyzePerfTables(f.db.pool,mode,statTables);
    for (const [filter,count] of cases) {
      await t.test(filter, async () => {
        assert.ok(count >= 50_000);
        const params = new URLSearchParams({q:'project = FLEET AND ' + filter,columns:'key,hierarchyLevel,team',limit:'50'});
        const sample = async () => {
          const start = performance.now();
          const result = await response<{count:number;items:unknown[];nextCursor:string}>(
            await f.request(f.viewer,'/query/search?' + params),200);
          const duration = performance.now() - start;
          assert.equal(result.count,count);
          assert.equal(result.items.length,50);
          assert.ok(result.nextCursor);
          return duration;
        };
        for (let warmup=0;warmup<3;warmup++) await sample();
        for (let run=1;run<=3;run++) {
          const samples: number[] = [];
          for (let target=5;samples.length<target;) {
            const sampleMs = await sample();
            samples.push(sampleMs);
            if (sampleMs >= 300) target = 20;
          }
          const p95 = samples.sort((a,b) => a-b)[Math.ceil(samples.length*.95)-1]!;
          console.log(mode,'run',run,filter,'HTTP p95',p95.toFixed(2),'ms (' + samples.length + ' samples)');
          assert.ok(p95<300,filter + ' p95 ' + p95.toFixed(2) + ' ms');
        }
      });
    }
  });
}
