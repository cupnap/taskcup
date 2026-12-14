import assert from 'node:assert/strict';
import {test} from 'node:test';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const volume = 200_000;
const key = 'PLAN';
const tables = ['issues', 'board_sprints', 'query_document_issue_rows'];
const dataset: TestDataset = {
  name: 'datedwork', sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    await seedPerfIssues(pool, key, volume, {analyze: false});
  },
};

for (const stats of perfStatsModes()) test('Planner calendar and live spreadsheet over 200,000 issues stay within HTTP p95 budgets (' + stats + ')', async t => {
  const f = await issueFixture(t, undefined, dataset);
  const project = await perfProject(f.db.pool, key);
  assert.equal(project.lastNumber, volume);
  await f.db.pool.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'viewer')", [project.id, f.viewer.id]);
  await analyzePerfTables(f.db.pool, stats, tables);
  const {rows: [dated]} = await f.db.pool.query<{count: number; firstDay: string; lastDay: string}>(`WITH days AS (
      SELECT (clock_timestamp() AT TIME ZONE admin_site_setting_text('timeZone'))::date AS today
    ) SELECT count(*)::int AS count,today::text AS "firstDay",(today+1)::text AS "lastDay" FROM issues,days
    WHERE project_id=$1 AND due_date BETWEEN today AND today+1 GROUP BY today`, [project.id]);
  assert.ok(dated!.count >= 1_000, 'The dataset has actual due dates on the requested day');
  const feed = async (input: unknown) => (await response<{path: string}>(
    await f.request(f.viewer, '/links/feeds', 'POST', input), 201)).path.replace(/^\/api(?=\/)/, '');
  const calendar = await feed({kind: 'calendar', name: 'Сегодня на терминале', projectId: project.id, pastDays: 0, futureDays: 1});
  const sheet = await feed({kind: 'spreadsheet', name: 'Сроки поставок',
    q: `project = PLAN AND due >= "${dated!.firstDay}" AND due <= "${dated!.lastDay}" ORDER BY key ASC`,
    columns: ['key', 'title', 'dueDate']});
  const queries = [
    {name: 'calendar', path: calendar, rows: (body: string) => body.split('BEGIN:VEVENT').length - 1},
    {name: 'spreadsheet', path: sheet, rows: (body: string) => body.split('\r\n').length - 2},
  ];
  const missed: string[] = [];
  for (let run = 1; run <= 3; run++) {
    const samples = queries.map(() => [] as number[]);
    for (let sample = 0; sample < 25; sample++) {
      for (const [index, query] of queries.entries()) {
        const start = performance.now();
        const res = await fetch(f.base + query.path);
        const body = await res.text();
        const elapsed = performance.now() - start;
        assert.equal(res.status, 200, `${query.name} returned ${res.status}`);
        assert.equal(query.rows(body), dated!.count, query.name);
        if (sample >= 5) samples[index]!.push(elapsed);
      }
    }
    for (const [index, query] of queries.entries()) {
      const sorted = samples[index]!.sort((a, b) => a - b);
      const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1]!;
      t.diagnostic(`${stats} run ${run}, ${query.name} p95 ${p95.toFixed(2)} ms (${sorted.length} requests, ${dated!.count} results)`);
      if (p95 >= 300) missed.push(`run ${run}, ${query.name}: p95 ${p95.toFixed(2)} ms exceeds 300 ms`);
    }
  }
  assert.deepEqual(missed, [], 'HTTP p95 budgets');
});
