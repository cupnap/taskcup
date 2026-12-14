import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue} from '@taskcup/shared';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const volume = 200_000;
const text = 'Проверьте номер пломбы на рампе №4';
const document = {version: 1, type: 'doc', content: [
  {type: 'paragraph', content: [{type: 'text', text, marks: [{type: 'strong'}]}]},
]};
const issues = perfIssues('RICH', volume);
const tables = ['issues', 'issue_history', 'editor_transfers', 'issue_checklist_items'];
const dataset: TestDataset = {
  name: 'richrenderer' + volume,
  sources: [...issues.sources, __filename],
  async build(pool) {
    await issues.build(pool);
    await disablePerfAutoAnalyze(pool, tables);
    const project = await perfProject(pool, 'RICH');
    for (let first = 1; first <= volume; first += 5000) {
      assert.equal((await pool.query(
        'UPDATE issues SET description=$1,description_doc=$2 WHERE project_id=$3 AND number BETWEEN $4 AND $5',
        [text, JSON.stringify(document), project.id, first, first + 4999],
      )).rowCount, 5000);
    }
  },
};

for (const mode of perfStatsModes()) for (let run = 1; run <= 3; run++) {
  test(`convert rich descriptions on ${volume} issues while creating and editing in the same project (${mode}, run ${run})`, async t => {
    const f = await issueFixture(t, undefined, dataset);
    const pool = f.db.pool;
    const project = await perfProject(pool, 'RICH');
    await pool.query("INSERT INTO project_members VALUES ($1,$2,'admin')", [project.id, f.admin.id]);
    await analyzePerfTables(pool, mode, tables);
    const root = '/projects/' + project.id;
    const start = performance.now();
    await response(await f.request(f.admin, root + '/editor-settings', 'PATCH', {
      renderers: {description: 'plain'}, confirmLoss: true,
    }), 200);
    const created: number[] = [];
    const edited: number[] = [];
    let state: string | undefined;
    while (performance.now() - start < 300_000) {
      const {rows: [job]} = await pool.query<{state: string}>('SELECT state FROM editor_transfers WHERE project_id=$1', [project.id]);
      state = job?.state;
      assert.ok(state);
      if (state === 'completed' || state === 'failed') break;
      const sample = created.length;
      const title = 'Проверка пломбы ' + sample;
      let at = performance.now();
      await response(await f.request(f.admin, root + '/issues', 'POST', {title, description: '**Рампа**'}), 201);
      created.push(performance.now() - at);
      at = performance.now();
      const issue = await response<Issue>(await f.request(f.admin, '/issues/RICH-' + (1 + (sample * 2347) % volume), 'PATCH', {title}), 200);
      assert.equal(issue.title, title);
      edited.push(performance.now() - at);
      await delay(50);
    }
    assert.equal(state, 'completed');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM issues WHERE project_id=$1 AND number<=$2 AND description_plain AND description_doc IS NULL AND description=$3',
      [project.id, volume, text])).rows[0]!.n, volume);
    assert.equal((await pool.query("SELECT processed FROM editor_transfers WHERE project_id=$1", [project.id])).rows[0]!.processed, volume);
    for (const [name, samples] of [['create', created], ['edit', edited]] as const) {
      assert.ok(samples.length >= 20, 'at least 20 samples for ' + name);
      const p95 = samples.sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1]!;
      t.diagnostic(`${mode} run ${run} ${name} p95 ${p95.toFixed(2)} ms, ${samples.length} samples`);
      assert.ok(p95 < 300, name + ' p95 exceeds 300 ms');
    }
  });
}
