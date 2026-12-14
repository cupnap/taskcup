import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {test} from 'node:test';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture,response} from './issues-fixture';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const size = 200000;
const projectKey = 'COLD';
const fields = ['targetStart','Target start','targetEnd','Target end'];
const dataset: TestDataset = {
  name:'plansdates',
  sources:[__filename,resolve(__dirname,'../src/seed-perf.ts')],
  async build(pool) {
    await disablePerfAutoAnalyze(pool,['issues']);
    const project = await seedPerfIssues(pool,projectKey,size,{analyze:false});
    const client = await pool.connect();
    try {
      await client.query("SET statement_timeout='5min'");
      await client.query(`UPDATE issues SET target_start=date '2028-02-01'+number%21,target_end=date '2028-03-01'+number%21
        WHERE project_id=$1 AND number%4<>0`,[project.id]);
    } finally {
      client.release(true);
    }
  },
};

for (const mode of perfStatsModes()) test('Target dates TQL on 200,000 issues (' + mode + ')', async t => {
  const f = await issueFixture(t,undefined,dataset);
  await f.db.pool.query(
    "INSERT INTO project_members(project_id,user_id,role) SELECT id,$1,'viewer' FROM projects WHERE key=$2", [f.viewer.id,projectKey],
  );
  await analyzePerfTables(f.db.pool,mode,['issues']);
  await t.test('issue card with target dates',async t => {
    for (let run=1;run<=3;run++) {
      const samples:number[] = [];
      for (let index=0;index<20;index++) {
        const start = performance.now();
        const res = await f.request(f.viewer,'/issues/' + projectKey + '-1');
        const card = await response<{extensions?:{targetDates?:{start:string}}}>(res,200);
        assert.equal(card.extensions?.targetDates?.start,'2028-02-02');
        samples.push(performance.now()-start);
      }
      const p95 = samples.sort((left,right) => left-right)[18]!;
      t.diagnostic(mode + ' run ' + run + ' issue card HTTP p95 ' + p95.toFixed(1) + ' ms');
      assert.ok(p95 < 100,'Card p95 must be below 100 ms');
    }
  });
  for (const field of fields) await t.test(field, async t => {
    const token = field.includes(' ') ? JSON.stringify(field) : field;
    const q = 'project = ' + projectKey + ' AND ' + token + ' >= "2028-02-01" AND ' +
      token + ' != "2000-01-01" ORDER BY ' + token;
    const url = '/query/search?' + new URLSearchParams({q,limit:'50'});
    const sample = async () => {
      const start = performance.now();
      const page = await response<{items:unknown[];count:number;nextCursor:string|null}>(await f.request(f.viewer,url),200);
      assert.equal(page.items.length,50);
      assert.equal(page.count,150000);
      assert.ok(page.nextCursor);
      return performance.now() - start;
    };
    for (let index=0;index<3;index++) await sample();
    for (let run=1;run<=3;run++) {
      const samples:number[] = [];
      for (let index=0;index<20;index++) samples.push(await sample());
      const p95 = samples.sort((left,right) => left-right)[18]!;
      t.diagnostic(mode + ' run ' + run + ' ' + field + ' HTTP p95 ' + p95.toFixed(1) + ' ms');
      assert.ok(p95 < 300, 'p95 must be below 300 ms');
    }
  });
});
