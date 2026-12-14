import assert from 'node:assert/strict';
import test from 'node:test';
import {Pool} from 'pg';
import type {Issue, QueryIssue} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const volume = 200_000;
const viewed = 50_000;
const issueDataset = perfIssues('FLEET', volume);
const dataset = {
  ...issueDataset,
  name: 'views200000',
  sources: [...issueDataset.sources, __filename],
  async build(pool: Pool) {
    const url = new URL(pool.options.connectionString!);
    url.searchParams.set('options', '-c transaction_timeout=900000');
    const seed = new Pool({connectionString: url.toString()});
    try {
      await disablePerfAutoAnalyze(seed, ['query_document_issue_rows']);
      await issueDataset.build(seed);
    } finally {
      await seed.end();
    }
  },
};
const tables = ['issues', 'query_issue_views', 'query_document_issue_rows'];
const workloads = [
  ['project = FLEET AND lastViewed > "2000-01-01" ORDER BY lastViewed DESC', viewed, 300, viewed],
  ['project = FLEET AND lastViewed != "2000-01-01" ORDER BY lastViewed DESC', viewed, 300, viewed],
  ['project = FLEET AND key IN workItemHistory() ORDER BY lastViewed DESC', 50, 300, viewed],
  ['project = FLEET AND key NOT IN issueHistory() ORDER BY lastViewed DESC', volume - 50, 250, viewed - 50],
] as const;

for (const mode of perfStatsModes()) test('personal issue history, search and detail at 200,000 issues (' + mode + ')', async t => {
  const f = await issueFixture(t, undefined, dataset);
  const project = await perfProject(f.db.pool, 'FLEET');
  await disablePerfAutoAnalyze(f.db.pool, tables);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')", [project.id, f.viewer.id]);
  await f.db.pool.query(`INSERT INTO query_issue_views(user_id,issue_id,viewed_at)
    SELECT $1,id,'2025-10-10T12:00:00Z'::timestamptz + number * interval '1 second'
    FROM issues WHERE project_id=$2 AND number<=$3`, [f.viewer.id, project.id, viewed]);
  await analyzePerfTables(f.db.pool, mode, tables);

  async function measure(name: string, budget: number, request: (index: number) => Promise<void>) {
    const misses: number[] = [];
    for (let run = 1; run <= 3; run++) {
      const samples: number[] = [];
      for (let index = 0; index < 25; index++) {
        const start = performance.now();
        await request(1 + index * 529 + run * 9001);
        if (index >= 5) samples.push(performance.now() - start);
      }
      const p95 = samples.sort((a, b) => a - b)[18]!;
      t.diagnostic(mode + ' run ' + run + ' ' + name + ' p95 ' + p95.toFixed(2) + ' ms');
      if (p95 >= budget) misses.push(p95);
    }
    assert.deepEqual(misses, [], name + ' p95 must be below ' + budget);
  }

  for (const [q, count, budget, first] of workloads) await t.test(q, () => measure(q, budget, async () => {
    const page = await response<{items: QueryIssue[]; count: number}>(await f.request(f.viewer,
      '/query/search?' + new URLSearchParams({q})), 200);
    assert.equal(page.count, count);
    assert.equal(page.items.length, 50);
    assert.equal(page.items[0]?.key, 'FLEET-' + first);
  }));

  await t.test('recent issues page', () => measure('recent issues page', 300, async () => {
    const page = await response<{items: {key: string}[]}>(await f.request(f.viewer, '/views/recent-issues'), 200);
    assert.equal(page.items.length, 50);
    assert.equal(page.items[0]?.key, 'FLEET-' + viewed);
  }));

  await t.test('issue card with logging enabled', () => measure('issue card with logging enabled', 100, async number => {
    const key = 'FLEET-' + number;
    assert.equal((await response<Issue>(await f.request(f.viewer, '/issues/' + key), 200)).key, key);
  }));
});
