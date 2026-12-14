import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seedPerfIssues } from '../src/seed-perf';
import { type TestDataset } from './harness';
import { issueFixture, response } from './issues-fixture';
import { perfProject, perfSources } from './perf-datasets';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';

const volume = 200_000;
const tables = ['issues', 'issue_statuses', 'release_versions', 'release_issue_versions', 'release_version_progress'];
const key = 'DEPOT';
const dataset: TestDataset = {
  name: 'depotversions',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    await seedPerfIssues(pool, key, volume, {analyze: false});
    const project = await perfProject(pool, key);
    await pool.query(
      `INSERT INTO release_versions(project_id,name,position,released)
       SELECT $1,'Раскатка терминалов ' || n,n,n <= 70 FROM generate_series(1,100) n`, [project.id],
    );
    await pool.query(
      `INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
       SELECT i.project_id,i.id,'fixVersions',v.id FROM issues i
       JOIN release_versions v ON v.project_id=i.project_id AND v.position=(i.number/2)%100+1
       WHERE i.project_id=$1 AND i.number%2=0`, [project.id],
    );
  },
};

for (const stats of perfStatsModes()) test('200k issues meet releases, board, search and card HTTP p95 budgets (' + stats + ')', async t => {
  const f = await issueFixture(t, undefined, dataset);
  await analyzePerfTables(f.db.pool, stats, tables);
  const project = await perfProject(f.db.pool, key);
  assert.equal(project.lastNumber, volume);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer'),($1,$3,'admin')", [project.id, f.viewer.id, f.admin.id]);
  const root = '/projects/' + project.id;
  const board = await response<{id: string; columns: {id: string}[]}>(await f.request(f.admin, root + '/boards', 'POST', {name: 'Отгрузка', kind: 'kanban'}), 201);
  const {rows: [version]} = await f.db.pool.query<{id: string}>(
    'SELECT id FROM release_versions WHERE project_id=$1 AND position=99', [project.id],
  );
  const versionId = version!.id;
  const versions = root + '/versions';
  const queries = [
    {name: 'versions', path: () => versions + '?limit=50', budget: 300, expected: 50},
    {name: 'version issues', path: () => versions + '/' + versionId + '/issues?limit=50', budget: 300, expected: 50},
    {name: 'Kanban final column', path: () => '/boards/' + board.id + '/cards?limit=50&columnId=' + board.columns.at(-1)!.id, budget: 300, expected: 50},
    {name: 'Kanban filter', path: () => '/boards/' + board.id + '/cards?limit=50&versionId=' + versionId, budget: 300, expected: 50},
    {name: 'version equality', path: () => tql('project = DEPOT AND fixVersion = "' + versionId + '"'), budget: 300, expected: 50, count: 1000},
    {name: 'version function and order', path: () => tql('project = DEPOT AND fixVersion IN unreleasedVersions(DEPOT) ORDER BY fixVersion ASC'), budget: 300, expected: 50, count: 30000},
    {name: 'issue list', path: () => root + '/issues?limit=50', budget: 300, expected: 50},
    {name: 'issue card', path: (index: number) => '/issues/DEPOT-' + (2 + index*997), budget: 100},
  ];
  const missed: string[] = [];
  for (let run = 1; run <= 3; run++) {
    const samples = queries.map(() => [] as number[]);
    for (let sample = 0; sample < 25; sample++) {
      for (const [index, query] of queries.entries()) {
        const start = performance.now();
        const res = await f.request(f.viewer, query.path(sample));
        const body = await res.json() as {items?: unknown[]; key?: string; count?: number};
        assert.equal(res.status, 200, query.name + ' ' + JSON.stringify(body));
        const elapsed = performance.now() - start;
        if (query.expected) assert.equal(body.items?.length, query.expected, query.name);
        else assert.ok(body.key?.startsWith('DEPOT-'));
        if (query.count) assert.equal(body.count, query.count, query.name);
        if (sample >= 5) samples[index]!.push(elapsed);
      }
    }
    for (const [index, query] of queries.entries()) {
      const sorted = samples[index]!.sort((a, b) => a - b);
      const p95 = sorted[Math.ceil(sorted.length*0.95)-1]!;
      t.diagnostic(`${stats} run ${run}, ${query.name} p95 ${p95.toFixed(2)} ms (${sorted.length} requests)`);
      if (p95 >= query.budget) missed.push(`run ${run}, ${query.name}: p95 ${p95.toFixed(2)} ms exceeds ${query.budget} ms`);
    }
  }
  assert.deepEqual(missed, [], 'HTTP p95 budgets');
});

function tql(q: string) {
  return '/query/search?' + new URLSearchParams({q, limit: '50'});
}
