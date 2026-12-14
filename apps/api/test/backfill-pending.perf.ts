import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Pool} from 'pg';
import {backfillReady, compactIssueRowsBackfill} from '../src/core';
import {Backfills} from '../src/core/backfills';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './database-templates';
import {issueFixture, response} from './issues-fixture';
import {perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

// Right after an upgrade the compact issue rows of existing issues are still being copied. Until the
// backfill completes, searches and board counters read the issue heap; they must keep their budgets.
const issueCount = 200_000;
const samples = 20;
const tables = ['issues', 'query_document_issue_rows'];
const dataset: TestDataset = {
  name: 'pending' + issueCount,
  sources: [__filename, ...perfSources],
  pendingBackfills: true,
  async build(pool: Pool) {
    await disablePerfAutoAnalyze(pool, tables);
    await seedPerfIssues(pool, 'PEND', issueCount, {analyze: false});
    // An upgraded database starts with an empty compact copy and a pending backfill.
    await pool.query('TRUNCATE query_document_issue_rows');
    await pool.query("UPDATE core_backfills SET completed_at=NULL,last_id=NULL WHERE name=$1", [compactIssueRowsBackfill]);
  },
};

for (const mode of perfStatsModes()) test('main reads keep their budgets on 200,000 issues while the compact rows backfill is pending (' + mode + ')', async t => {
  const f = await issueFixture(t, undefined, dataset);
  // Keep the unfilled state for the whole measurement.
  await f.app.get(Backfills).onModuleDestroy();
  assert.equal(backfillReady(compactIssueRowsBackfill), false);
  const {pool} = f.db;
  const {rows: [project]} = await pool.query<{id: string}>("SELECT id FROM projects WHERE key='PEND'");
  await pool.query("INSERT INTO project_members VALUES($1,$2,'member')", [project!.id, f.member.id]);
  const {rows: [board]} = await pool.query<{id: string}>('SELECT id FROM boards WHERE project_id=$1 ORDER BY id LIMIT 1', [project!.id]);
  await analyzePerfTables(pool, mode, tables);
  const search = (q: string) => '/query/search?' + new URLSearchParams({q, limit: '50'});
  const reads = [
    {name: 'issue card', path: '/issues/PEND-150000', budget: 100},
    {name: 'project issue list', path: '/projects/' + project!.id + '/issues?limit=50', budget: 300},
    {name: 'TQL project by rank', path: search('project = PEND ORDER BY rank'), budget: 300},
    {name: 'TQL assignee and status', path: search('project = PEND AND assignee IS EMPTY AND statusCategory != done ORDER BY created DESC'), budget: 300},
    ...(board ? [{name: 'board overview', path: '/boards/' + board.id + '/overview', budget: 300}] : []),
  ];
  const failures: string[] = [];
  for (let run = 1; run <= 3; run++) {
    for (const {name, path, budget} of reads) {
      const timings: number[] = [];
      for (let index = 0; index < samples + 3; index++) {
        const start = performance.now();
        await response(await f.request(f.member, path), 200);
        if (index >= 3) timings.push(performance.now() - start);
      }
      timings.sort((a, b) => a - b);
      const p95 = timings[Math.ceil(samples * 0.95) - 1]!;
      t.diagnostic(`${mode} run ${run} ${name} p95 ${p95.toFixed(1)} ms`);
      if (p95 >= budget) failures.push(`run ${run} ${name} p95 ${p95.toFixed(1)} ms ≥ ${budget} ms`);
    }
  }
  assert.equal(backfillReady(compactIssueRowsBackfill), false);
  assert.deepEqual(failures, []);
});
