import assert from 'node:assert/strict';
import test from 'node:test';
import type {Issue, IssueSummary, Page, ProjectComponent, QueryIssue} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const issueCount = 200_000;
const tables = ['issues', 'project_components', 'issue_components'];
const frequentName = 'Магистральные рейсы';
const selectiveName = 'Выдача заказов · Север';
const dataset: TestDataset = {
  name: 'component200k',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    const project = await seedPerfIssues(pool, 'SHIPPER', issueCount, {analyze: false});
    const {rows: [components]} = await pool.query<{ids: string[]}>(
      `WITH names AS (
        SELECT 0 AS position,$3::text AS name UNION ALL SELECT 1,$4
        UNION ALL SELECT n,'Пункты обработки · сектор ' || n::text FROM generate_series(2,79) n
      ), inserted AS (
        INSERT INTO project_components(project_id,name,lead_id)
        SELECT $1,name,CASE WHEN position=1 THEN $2::uuid END FROM names
        RETURNING id,name
      )
      SELECT array_agg(id ORDER BY position) AS ids FROM inserted JOIN names USING(name)`,
      [project.id, project.ownerId, frequentName, selectiveName],
    );
    await pool.query(
      `INSERT INTO issue_components(project_id,issue_id,component_id)
        SELECT i.project_id,i.id,($2::uuid[])[CASE WHEN i.number%4=0 THEN 1 ELSE 2+i.number%79 END]
        FROM issues i WHERE i.project_id=$1 AND i.number%7<>0
        UNION ALL
        SELECT i.project_id,i.id,($2::uuid[])[CASE WHEN i.number%4=0 THEN 3 ELSE 1 END]
        FROM issues i WHERE i.project_id=$1 AND i.number%13=0 AND i.number%7<>0`,
      [project.id, components!.ids],
    );
  },
};

for (const mode of perfStatsModes()) test('Components and TQL meet HTTP p95 budgets across 200k issues (' + mode + ' statistics)', async t => {
  const f = await issueFixture(t, undefined, dataset);
  const project = await perfProject(f.db.pool, 'SHIPPER');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [project.id, f.viewer.id]);
  await analyzePerfTables(f.db.pool, mode, tables);
  const {rows: [volume]} = await f.db.pool.query<{issues: number; links: number; components: number}>(
    `SELECT (SELECT count(*)::int FROM issues WHERE project_id=$1) AS issues,
      (SELECT count(*)::int FROM issue_components WHERE project_id=$1) AS links,
      (SELECT count(*)::int FROM project_components WHERE project_id=$1) AS components`,
    [project.id],
  );
  assert.equal(volume?.issues, issueCount);
  assert.equal(volume?.components, 80);
  assert.ok(volume.links > 180_000);
  const path = '/projects/' + project.id;
  const request = (url: string) => f.request(f.viewer, url);
  const search = async (q: string) => {
    const page = await response<{items: QueryIssue[]; count: number; nextCursor: string}>(
      await request('/query/search?' + new URLSearchParams({q, columns: 'key,component', limit: '50'})), 200,
    );
    assert.equal(page.items.length, 50);
    assert.ok(page.count > 50);
    assert.ok(page.nextCursor);
    assert.ok(page.items.every(item => Array.isArray(item.values?.component)));
    return page;
  };
  const probes = [
    {name: 'list', budget: 300, async run() {
      const page = await response<Page<IssueSummary>>(await request(path + '/issues?limit=50'), 200);
      assert.equal(page.items.length, 50);
      assert.ok(page.nextCursor);
    }},
    {name: 'card', budget: 100, async run(index: number) {
      const key = project.key + '-' + (1 + index * 6211);
      const issue = await response<Issue>(await request('/issues/' + key), 200);
      assert.equal(issue.key, key);
    }},
    {name: 'TQL frequent', budget: 300, async run() {
      const page = await search('component = ' + JSON.stringify(frequentName));
      assert.ok(page.count > 40_000);
    }},
    {name: 'TQL lead and sort', budget: 300, async run() {
      const page = await search('component IN componentsLeadByUser(' + project.ownerId + ') ORDER BY component ASC');
      assert.ok(page.count > 1_000 && page.count < 2_000);
    }},
    {name: 'catalogue', budget: 150, async run() {
      const page = await response<Page<ProjectComponent>>(await request(path + '/components?limit=50'), 200);
      assert.equal(page.items.length, 50);
      assert.ok(page.nextCursor);
      assert.ok((page.items.find(component => component.name === frequentName)?.issueCount ?? 0) > 40_000);
    }},
  ];
  for (const {name, budget, run: probe} of probes) await t.test(name, async t => {
    for (let run = 1; run <= 3; run++) {
      const times: number[] = [];
      for (let index = 0; index < 29; index++) {
        const start = performance.now();
        await probe(index);
        if (index >= 4) times.push(performance.now() - start);
      }
      times.sort((a, b) => a - b);
      const p95 = times[Math.ceil(times.length * 0.95) - 1]!;
      t.diagnostic(`${mode} run ${run}, ${issueCount} issues, ${volume.links} links, 25 samples: ${name} p95 ${p95.toFixed(2)} ms`);
      assert.ok(p95 < budget, name + ' exceeded its ' + budget + ' ms p95 budget');
    }
  });
});
