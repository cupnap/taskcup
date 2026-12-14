import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Pool} from 'pg';
import {seedPerfIssues} from '../src/seed-perf';
import {issueFixture} from './issues-fixture';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const tables = [
  'issues', 'query_document_issue_rows', 'issue_history', 'issue_resolutions', 'projects', 'project_members', 'issue_statuses',
];
const projectKeys = ['PORT', 'HUB', 'CARGO', 'RAMP'];
const issuesPerProject = 50_000;
const marked = 307;

for (const mode of perfStatsModes()) test('TQL resolution meets the p95 budget on 200,000 issues with ' + mode + ' statistics', async (t) => {
  const f = await issueFixture(t);
  const pool = new Pool({connectionString: process.env.DATABASE_URL});
  let resolutionId: string;
  try {
    await disablePerfAutoAnalyze(pool, tables);
    for (const key of projectKeys) {
      const {id} = await seedPerfIssues(pool, key, issuesPerProject, {analyze: false});
      await pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [id, f.viewer.id]);
    }
    const {rows: [resolution]} = await pool.query<{id: string}>(
      "INSERT INTO issue_resolutions(name,position) VALUES('Перемещение подтверждено',5) RETURNING id");
    resolutionId = resolution!.id;
    await pool.query('UPDATE issues SET resolution_id=$1 WHERE number % $2=0', [resolutionId, marked * 2]);
    await pool.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
      SELECT id,$1,'resolution','null'::jsonb,to_jsonb($2::text)
      FROM issues WHERE number % $3=0`, [f.admin.id, resolutionId, marked]);
    assert.equal((await pool.query<{count: number}>('SELECT count(*)::int AS count FROM issues')).rows[0]!.count,
      projectKeys.length * issuesPerProject);
    await analyzePerfTables(pool, mode, tables);
  } finally {
    await pool.end();
  }

  const queries = [
    {q: 'resolution = ' + resolutionId, count: projectKeys.length * Math.floor(issuesPerProject / (marked * 2))},
    {q: 'resolution WAS "Перемещение подтверждено" ORDER BY rank',
      count: projectKeys.length * Math.floor(issuesPerProject / marked)},
    {q: 'ORDER BY resolution', count: projectKeys.length * issuesPerProject},
  ];
  for (let run = 1; run <= 3; run++) {
    const timings = queries.map(() => [] as number[]);
    for (let iteration = 0; iteration < 23; iteration++) {
      for (const [index, {q, count}] of queries.entries()) {
        const start = performance.now();
        const res = await f.request(f.viewer, '/query/search?' + new URLSearchParams({q, limit: '50'}));
        const page = await res.json() as {items: unknown[]; count: number; nextCursor: string};
        const elapsed = performance.now() - start;
        assert.equal(res.status, 200, q + ': ' + JSON.stringify(page));
        assert.equal(page.count, count, q);
        assert.equal(page.items.length, 50, q);
        assert.ok(page.nextCursor);
        if (iteration >= 3) timings[index]!.push(elapsed);
      }
    }
    for (const [index, {q}] of queries.entries()) {
      const sorted = timings[index]!.sort((a, b) => a - b);
      const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1]!;
      console.log(`${mode} run ${run} ${q} p95 ${p95.toFixed(2)} ms`);
      assert.ok(p95 < 300, q + ' exceeded the 300 ms budget');
    }
  }
});
