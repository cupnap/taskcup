import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Issue, IssueSummary, Page } from '@taskcup/shared';
import { seedPerfIssues } from '../src/seed-perf';
import type { TestDataset } from './harness';
import { issueFixture, response } from './issues-fixture';
import { perfProject, perfSources } from './perf-datasets';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';

const projectKey = 'FREIGHT';
const total = 200_000;
const tables = ['issues', 'issue_attachments'];
const dataset: TestDataset = {
  name: 'attachmentcount200k',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    const project = await seedPerfIssues(pool, projectKey, total, {analyze: false});
    await pool.query(`INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview)
      SELECT gen_random_uuid(),i.id,$2,'Маршрут '||i.number||' / '||f||'.pdf','application/pdf',i.number+f,false
      FROM issues i CROSS JOIN LATERAL generate_series(1,1+i.number%3) AS f
      WHERE i.project_id=$1 AND i.number%4=0`, [project.id, project.ownerId]);
  },
};

for (const mode of perfStatsModes()) test('attachment search at 200,000 issues (' + mode + ')', async t => {
  const {db, request, viewer} = await issueFixture(t, undefined, dataset);
  const project = await perfProject(db.pool, projectKey);
  await db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [project.id, viewer.id]);
  await analyzePerfTables(db.pool, mode, tables);
  assert.equal(project.lastNumber, total);
  const search = (q: string) => '/query/search?' + new URLSearchParams({q, limit: '50'});
  const scenarios = [
    {name: 'has attachments + sort', path: search('project = FREIGHT AND attachments IS NOT EMPTY ORDER BY attachments DESC'), count: 50_000},
    {name: 'negation + sort', path: search('project = FREIGHT AND NOT attachments IS NOT EMPTY ORDER BY attachments ASC'), count: 150_000},
    {name: 'wide attachment sort', path: search('project = FREIGHT ORDER BY attachments DESC'), count: total},
    {name: 'project list', path: '/projects/' + project.id + '/issues?limit=50'},
    {name: 'issue detail', path: '/issues/FREIGHT-200000', card: true},
  ];
  for (let run = 1; run <= 3; run++) {
    const samples = scenarios.map(() => [] as number[]);
    for (let i = 0; i < 25; i++) {
      for (const [index, scenario] of scenarios.entries()) {
        const started = performance.now();
        const result = await response<(Page<IssueSummary> & {count?: number}) | Issue>(
          await request(viewer, scenario.path), 200,
        );
        if ('items' in result) {
          assert.equal(result.items.length, 50);
          assert.ok(result.nextCursor);
          if (scenario.count !== undefined) assert.equal(result.count, scenario.count);
        } else assert.equal(result.key, 'FREIGHT-200000');
        if (i >= 5) samples[index]!.push(performance.now() - started);
      }
    }
    for (const [index, scenario] of scenarios.entries()) {
      const latencies = samples[index]!.sort((a, b) => a - b);
      const p95 = latencies[Math.ceil(latencies.length * 0.95) - 1]!;
      t.diagnostic('run ' + run + ' ' + scenario.name + ' p95 ' + p95.toFixed(2) + ' ms');
      assert.ok(p95 < (scenario.card ? 100 : 300), scenario.name + ' p95 exceeded budget');
    }
  }
});
