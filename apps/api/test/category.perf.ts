import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {CategoryTransfer, Issue, IssueCategory} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const volume = 200_000;
const key = 'CAT';
const tables = ['issues', 'issue_categories', 'issue_history', 'project_issue_categories'];
const dataset: TestDataset = {
  name: 'categories200k',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    const project = await seedPerfIssues(pool, key, volume, {analyze: false});
    await pool.query(
      `WITH source AS (
         INSERT INTO project_issue_categories(project_id,name,color) VALUES($1,'Магистральные перевозки','#315488') RETURNING id
       )
       INSERT INTO issue_categories(project_id,issue_id,category_id,issue_number)
       SELECT i.project_id,i.id,source.id,i.number FROM issues i CROSS JOIN source WHERE i.project_id=$1`, [project.id],
    );
  },
};
const p95 = (times: number[]) => [...times].sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1]!;

for (const mode of perfStatsModes()) for (let run = 1; run <= 3; run++) {
  test(`200,000 category links on project list, TQL and background retirement (${mode} run ${run})`, {timeout: 240_000}, async t => {
    const f = await issueFixture(t, undefined, dataset);
    const project = await perfProject(f.db.pool, key);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin'),($1,$3,'member')", [project.id, f.admin.id, f.member.id]);
    const path = '/projects/' + project.id;
    const catalog = path + '/categories';
    const {rows: [source]} = await f.db.pool.query<{id: string}>(
      'SELECT id FROM project_issue_categories WHERE project_id=$1', [project.id],
    );
    const target = await response<IssueCategory>(await f.request(f.admin, catalog, 'POST', {
      name: 'Складские заявки', color: '#237581',
    }), 201);
    assert.ok(source);
    await analyzePerfTables(f.db.pool, mode, tables);

    const metrics = [
      ['category-sorted list', path + '/issues?' + new URLSearchParams({categoryId: source.id, sort: 'category'})],
      ['number-sorted list', path + '/issues?' + new URLSearchParams({categoryId: source.id})],
      ['positive TQL', '/query/search?' + new URLSearchParams({
        q: `project = ${key} AND issueCategory = "${source.id}" ORDER BY issueCategory ASC`, columns: 'key,issueCategory',
      })],
      ['negative TQL', '/query/search?' + new URLSearchParams({
        q: `project = ${key} AND issueCategory != "${target.id}" ORDER BY issueCategory ASC`, columns: 'key,issueCategory',
      })],
      ['card', '/issues/' + key + '-1'],
    ] as const;
    const slowEndpoints: string[] = [];
    for (const [name, url] of metrics) {
      const times = [];
      for (let i = 0; i < 25; i++) {
        const start = performance.now();
        const result = await response<{items?: unknown[]; count?: number}>(await f.request(f.member, url), 200);
        if (i >= 4) times.push(performance.now() - start);
        if (name !== 'card') assert.ok(result.items?.length);
        if (name.includes('TQL')) assert.equal(result.count, volume);
      }
      const measured = p95(times);
      t.diagnostic(`${mode} run ${run}, ${name} p95 ${measured.toFixed(1)} ms`);
      if (measured >= (name === 'card' ? 100 : 300)) slowEndpoints.push(name);
    }

    const {rows: [sample]} = await f.db.pool.query<{numbers: number[]}>(
      `SELECT array_agg(number ORDER BY id) AS numbers FROM (
         SELECT number,id FROM issues WHERE project_id=$1 AND number%3761=0 ORDER BY id LIMIT 29
       ) sample`, [project.id],
    );
    assert.equal(sample?.numbers.length, 29);
    const start = performance.now();
    const job = await response<CategoryTransfer>(await f.request(f.admin, catalog + '/' + source.id + '/retire', 'POST', {version: 1}), 202);
    const jobState = async () => (await f.db.pool.query<{state: string; processed: number; total: number}>(
      'SELECT state,processed,total FROM category_transfers WHERE id=$1', [job.id],
    )).rows[0]!;
    let state = await jobState();
    const startsBy = Date.now() + 8_000;
    while (!state.processed && state.state !== 'failed' && Date.now() < startsBy) {
      await delay(25);
      state = await jobState();
    }
    assert.equal(state.state, 'running');
    const creates: number[] = [];
    const edits: number[] = [];
    for (const [i, number] of sample.numbers.entries()) {
      const title = 'Сверить отгрузочные документы · ' + i;
      await Promise.all([
        (async () => {
          const begun = performance.now();
          const result = await response<Issue>(await f.request(f.member, path + '/issues', 'POST', {
            title, extensions: {category: target.id},
          }), 201);
          if (i >= 4) creates.push(performance.now() - begun);
          assert.equal(result.title, title);
        })(),
        (async () => {
          const begun = performance.now();
          const result = await response<Issue>(await f.request(f.member, '/issues/' + key + '-' + number, 'PATCH', {title}), 200);
          if (i >= 4) edits.push(performance.now() - begun);
          assert.equal(result.title, title);
        })(),
      ]);
      assert.equal((await jobState()).state, 'running', 'Write latency sampled outside active retirement');
    }
    const finishesBy = Date.now() + 100_000;
    do {
      await delay(100);
      state = await jobState();
    } while (state.state === 'running' && Date.now() < finishesBy);
    assert.deepEqual(state, {state: 'completed', processed: volume, total: volume});
    const {rows: [checks]} = await f.db.pool.query(
      `SELECT (SELECT count(*)::int FROM issue_categories WHERE category_id=$1) AS links,
        (SELECT count(*)::int FROM issue_history WHERE field='category') AS history,
        (SELECT count(*)::int FROM outbox_events WHERE type='categories.changed' AND payload->>'categoryId'=$1::text) AS events`,
      [source.id],
    );
    assert.deepEqual(checks, {links: 0, history: volume, events: 1});
    t.diagnostic(`${mode} run ${run}, create p95 ${p95(creates).toFixed(1)} ms, edit p95 ${p95(edits).toFixed(1)} ms, removal ${((performance.now() - start) / 1000).toFixed(1)} s`);
    assert.ok(p95(creates) < 300);
    assert.ok(p95(edits) < 300);
    assert.deepEqual(slowEndpoints, [], 'One or more endpoints exceeded their latency budgets');
  });
}
