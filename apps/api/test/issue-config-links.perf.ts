import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue, IssueLink, Page} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import {issueFixture, response} from './issues-fixture';
import {seedPool} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const tables = ['issues', 'issue_links', 'issue_link_types'];
const samples = 20;

for (const mode of perfStatsModes()) test('issue link search and card with 200,000 issues (' + mode + ')', async t => {
  const f = await issueFixture(t);
  const pool = f.db.pool;
  await disablePerfAutoAnalyze(pool, tables);
  const seed = seedPool();
  const project = await seedPerfIssues(seed, 'PERF', 200_000, {analyze: false}).finally(() => seed.end());
  await pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [project.id, f.viewer.id]);
  const links = await pool.query(
    `INSERT INTO issue_links(source_id,target_id,kind)
     SELECT src.id,dst.id,'blocks' FROM issues src JOIN issues dst
       ON dst.project_id=src.project_id AND dst.number=src.number+1
     WHERE src.project_id=$1 AND src.number%50=0`, [project.id],
  );
  assert.equal(links.rowCount, 3999);
  await analyzePerfTables(pool, mode, tables);

  const query = (q: string) => '/query/search?' + new URLSearchParams({q, limit: '50'});
  const queryCases = [
    {name: 'filter and sort', path: query('issueLinkType = blocks ORDER BY issueLinkType'), count: 3999, budget: 300},
    {name: 'negative filter', path: query('project = PERF AND issueLinkType NOT IN (blocks) ORDER BY rank DESC'), count: 196_001, budget: 300},
    {name: 'all issue link sort', path: query('project = PERF ORDER BY issueLinkType'), count: 200_000, budget: 300},
    {name: 'issue list', path: '/projects/' + project.id + '/issues', expected: 50, budget: 300},
    {name: 'card', path: '/issues/PERF-50', issue: true, budget: 100},
    {name: 'card links', path: '/issues/PERF-50/links', expected: 1, budget: 100},
  ];
  for (let run = 1; run <= 3; run++) {
    const timings = queryCases.map(() => [] as number[]);
    for (let index = 0; index < samples + 3; index++) {
      for (const [caseIndex, item] of queryCases.entries()) {
        const start = performance.now();
        const result = await f.request(f.viewer, item.path);
        if (item.issue) assert.equal((await response<Issue>(result, 200)).key, 'PERF-50');
        else {
          const page = await response<Page<IssueLink> & {count?: number}>(result, 200);
          assert.equal(page.items.length, item.expected ?? 50);
          if (item.count !== undefined) assert.equal(page.count, item.count);
        }
        if (index >= 3) timings[caseIndex]!.push(performance.now() - start);
      }
    }
    for (const [caseIndex, item] of queryCases.entries()) {
      const ms = timings[caseIndex]!.sort((a, b) => a - b)[Math.ceil(samples * 0.95) - 1]!;
      t.diagnostic('run ' + run + ' ' + item.name + ' p95 ' + ms.toFixed(1) + ' ms');
      assert.ok(ms < item.budget, item.name + ' exceeded ' + item.budget + ' ms');
    }
  }
});
