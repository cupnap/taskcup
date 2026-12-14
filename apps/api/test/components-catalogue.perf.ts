import assert from 'node:assert/strict';
import test from 'node:test';
import type {Page, ProjectComponent} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const sizes = [200_000, 400_000] as const;
const tables = ['issues', 'project_components', 'issue_components'];
const key = 'CATALOGUE';
const linkedComponents = 50;
const linkCap = 25_000;

function catalogueDataset(issueCount: number): TestDataset {
  return {
    name: 'componentcatalogue' + issueCount,
    sources: [__filename, ...perfSources],
    async build(pool) {
      await disablePerfAutoAnalyze(pool, tables);
      const {id} = await seedPerfIssues(pool, key, issueCount, {analyze: false});
      await pool.query(
        `WITH names AS (
          SELECT n,'Зона обработки · терминал ' || lpad(n::text,3,'0') AS name FROM generate_series(1,80) n
        ), inserted AS (
          INSERT INTO project_components(project_id,name) SELECT $1,name FROM names RETURNING id,name
        ), components AS (
          SELECT array_agg(id ORDER BY n) AS ids FROM inserted JOIN names USING(name)
        )
        INSERT INTO issue_components(project_id,issue_id,component_id)
          SELECT i.project_id,i.id,ids[CASE WHEN i.number<=$2 THEN 1+i.number%$3 ELSE 1+$3+i.number%30 END]
          FROM issues i CROSS JOIN components WHERE i.project_id=$1`,
        [id, linkCap, linkedComponents],
      );
    },
  };
}

for (const mode of perfStatsModes()) test('component catalogue p95 stays below 150 ms as unrelated project issues double (' + mode + ')', async t => {
  const results: number[] = [];
  for (const issueCount of sizes) await t.test(issueCount + ' issues', async t => {
    const f = await issueFixture(t, undefined, catalogueDataset(issueCount));
    const project = await perfProject(f.db.pool, key);
    assert.equal(project.lastNumber, issueCount);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [project.id, f.viewer.id]);
    await analyzePerfTables(f.db.pool, mode, tables);
    const path = '/projects/' + project.id + '/components?limit=' + linkedComponents;
    const probe = async () => {
      const page = await response<Page<ProjectComponent>>(await f.request(f.viewer, path), 200);
      assert.equal(page.items.length, linkedComponents);
      assert.ok(page.nextCursor);
      assert.equal(page.items.reduce((count, item) => count + item.issueCount, 0), linkCap);
    };
    for (let run = 1; run <= 3; run++) {
      const times: number[] = [];
      for (let index = 0; index < 29; index++) {
        const start = performance.now();
        await probe();
        if (index >= 4) times.push(performance.now() - start);
      }
      times.sort((a, b) => a - b);
      const p95 = times[Math.ceil(times.length * .95) - 1]!;
      t.diagnostic(`${mode} run ${run}, ${issueCount} issues, ${linkCap} links on page, 25 samples: catalogue p95 ${p95.toFixed(2)} ms`);
      assert.ok(p95 < 150, 'Catalogue p95 exceeded 150 ms');
      results.push(p95);
    }
  });
  const baseline = Math.max(...results.slice(0, 3));
  const doubled = Math.max(...results.slice(3));
  assert.ok(doubled <= baseline + 15, `Unrelated issues raised p95 from ${baseline.toFixed(2)} to ${doubled.toFixed(2)} ms`);
});
