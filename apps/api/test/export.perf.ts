import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {IssueExportJob} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const tables = ['issues', 'query_document_issue_rows', 'query_documents', 'issue_comments', 'issue_statuses', 'projects'];
const projects = ['FLEET', 'CARGO', 'DEPOT', 'ROUTE'];
const dataset: TestDataset = {name: 'export200k', sources: [__filename, ...perfSources], async build(pool) {
  await disablePerfAutoAnalyze(pool, tables);
  for (const project of projects) await seedPerfIssues(pool, project, 50_000, {analyze: false});
}};

function p95(times: number[]) {
  return times.sort((a, b) => a - b)[Math.ceil(times.length * .95) - 1]!;
}

for (const mode of perfStatsModes()) test('200k-issue all-fields CSV is immutable and leaves project reads and writes within budget (' + mode + ')', async t => {
  const f = await issueFixture(t, undefined, dataset);
  await f.db.pool.query(`INSERT INTO project_members SELECT id,$1,'viewer'
    FROM projects WHERE key=ANY($2::text[])`, [f.viewer.id, projects]);
  await f.db.pool.query("INSERT INTO project_members SELECT id,$1,'member' FROM projects WHERE key='FLEET'", [f.member.id]);
  await f.db.pool.query('UPDATE export_settings SET max_rows=200000');
  await analyzePerfTables(f.db.pool, mode, tables);
  const {rows: [fleet]} = await f.db.pool.query<{id: string}>("SELECT id FROM projects WHERE key='FLEET'");
  const {rows: [count]} = await f.db.pool.query<{count: number}>('SELECT count(*)::int FROM issues');
  assert.equal(count?.count, 200_000);

  const fastPaths = [
    {name: 'list', path: '/projects/' + fleet!.id + '/issues?limit=50', budget: 300},
    {name: 'search', path: '/query/search?' + new URLSearchParams({q: 'project = FLEET ORDER BY rank', limit: '50'}), budget: 300},
    {name: 'card', path: '/issues/FLEET-25000', budget: 100},
  ];
  const csv = {q: 'project IN (FLEET, CARGO, DEPOT, ROUTE) AND rank <= 50000 ORDER BY key',
    fields: 'all', format: 'csv'};
  for (const path of fastPaths) await response(await f.request(f.viewer, path.path), 200);

  for (let run = 1; run <= 3; run++) {
    const started = performance.now();
    let job = await response<IssueExportJob>(await f.request(f.viewer, '/export/jobs', 'POST', csv), 202);
    const path = '/export/jobs/' + job.id;
    const timings = new Map<string, number[]>();
    const record = async (name: string, request: () => Promise<unknown>) => {
      const before = performance.now();
      await request();
      const samples = timings.get(name) ?? [];
      samples.push(performance.now() - before);
      timings.set(name, samples);
    };
    let iteration = 0;
    while ((job.state === 'queued' || job.state === 'running') && performance.now() - started < 180_000) {
      for (const {name, path} of fastPaths)
        await record(name, async () => response(await f.request(f.viewer, path), 200));
      await record('create', async () => response(await f.request(f.member, '/projects/' + fleet!.id + '/issues', 'POST', {
        title: 'Проверка доступности выгрузки — ' + run + '/' + (++iteration),
      }), 201));
      await delay(5);
      job = await response<IssueExportJob>(await f.request(f.viewer, path), 200);
    }
    assert.equal(job.state, 'completed', JSON.stringify(job));
    assert.equal(job.processed, 200_000);
    console.log(mode, 'run', run, '200k export complete', (performance.now() - started).toFixed(2), 'ms');
    for (const {name, budget} of [...fastPaths, {name: 'create', budget: 300}]) {
      const samples = timings.get(name)!;
      assert.ok(samples.length >= 20, name + ' had too few concurrent samples');
      const result = p95(samples);
      console.log(mode, 'run', run, name, 'p95', result.toFixed(2), 'ms', 'samples', samples.length);
      assert.ok(result < budget, name + ' exceeded ' + budget + ' ms');
    }
    const download = async () => {
      const res = await f.request(f.viewer, path + '/file');
      assert.equal(res.status, 200, res.status === 200 ? undefined : await res.text());
      let lines = 0;
      const hash = createHash('sha256');
      for await (const chunk of res.body!) {
        hash.update(chunk);
        for (const byte of chunk) if (byte === 10) lines++;
      }
      assert.equal(lines, 200_001);
      return hash.digest('hex');
    };
    const before = await download();
    const edited = '/issues/FLEET-49999';
    const {version} = await response<{version: number}>(await f.request(f.member, edited), 200);
    await response(await f.request(f.member, edited, 'PATCH', {title: 'Уточнение по грузу № ' + run, version}), 200);
    assert.equal(await download(), before);
    await response(await f.request(f.viewer, path, 'DELETE'), 200);
  }
});
