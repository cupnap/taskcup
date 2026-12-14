import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture} from './issues-fixture';
import {issueToolClient} from './mcp-issues-client';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, perfStatsModes} from './perf-stats';

const samples = 23;
const databaseSize = 200_000;
const issueNumber = (run: number, sample: number) => 1 + run * 231 + sample * 1789;
const p95 = (values: number[]) => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!;

for (const mode of perfStatsModes()) test('200k issues through MCP context and text search (' + mode + ' statistics)', async t => {
  const f = await issueFixture(t, undefined, perfIssues('FLEET', databaseSize));
  const project = await perfProject(f.db.pool, 'FLEET');
  assert.equal(project.lastNumber, databaseSize);
  const roots = Array.from({length: 3}, (_, run) => Array.from({length: samples}, (_, i) => issueNumber(run, i))).flat();
  await f.db.pool.query(`INSERT INTO issue_links(source_id,target_id,kind)
    SELECT source.id,target.id,'blocks' FROM issues source JOIN issues target
    ON target.project_id=source.project_id AND target.number=source.number+1
    WHERE source.project_id=$1 AND source.number=ANY($2::integer[])`, [project.id, roots]);
  await analyzePerfTables(f.db.pool, mode, ['issues', 'issue_links', 'projects', 'project_members']);
  const durations: {search: number; graph: number}[] = [];
  for (let run = 0; run < 3; run++) {
    const reader = await f.user('Диспетчер маршрута ' + (run + 1));
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [project.id, reader.id]);
    const call = await issueToolClient(f, reader, ['read'], false);
    const searchTimes: number[] = [];
    const graphTimes: number[] = [];
    for (let i = 0; i < samples; i++) {
      const start = performance.now();
      const result = await call<{items: {projectId: string}[]}>('searchTaskcupWork', {text: 'накладную'});
      const middle = performance.now();
      const number = issueNumber(run, i);
      const graph = await call<{issue: {key: string}; relations: {items: {issue: {key: string}}[]}}>('getWorkGraphContext', {
        issueKey: 'FLEET-' + number,
      });
      const end = performance.now();
      assert.equal(result.items.length, 20);
      assert.ok(result.items.every(item => item.projectId === project.id));
      assert.equal(graph.issue.key, 'FLEET-' + number);
      assert.deepEqual(graph.relations.items.map(item => item.issue.key), ['FLEET-' + (number + 1)]);
      if (i >= 3) {
        searchTimes.push(middle - start);
        graphTimes.push(end - middle);
      }
    }
    const metrics = {search: p95(searchTimes), graph: p95(graphTimes)};
    durations.push(metrics);
    t.diagnostic(mode + ' run ' + (run + 1) + ' MCP text search p95 ' + metrics.search.toFixed(2) +
      ' ms, issue context p95 ' + metrics.graph.toFixed(2) + ' ms');
  }
  assert.ok(durations.every(({search, graph}) => search < 300 && graph < 100), JSON.stringify(durations));
});
