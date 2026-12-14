import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {ComponentTransfer, Issue, IssueComponent} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import {waitForComponentTransfer} from './fixtures/component-transfer';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const volume = 200_000;
const key = 'TERM';
const tables = ['issues', 'issue_components', 'issue_history', 'project_components'];
const data: TestDataset = {
  name: 'componenttransfer200k',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    const project = await seedPerfIssues(pool, key, volume, {analyze: false});
    await pool.query(
      `WITH component AS (
         INSERT INTO project_components(project_id,name) VALUES($1,'Магистральные перевозки') RETURNING id
       )
       INSERT INTO issue_components(project_id,issue_id,component_id)
       SELECT i.project_id,i.id,c.id FROM issues i CROSS JOIN component c WHERE i.project_id=$1`, [project.id],
    );
  },
};

const p95 = (times: number[]) => times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1]!;

for (const mode of perfStatsModes()) for (let run = 1; run <= 3; run++)
  test(`move 200,000 component links while creating and editing issues (${mode} run ${run})`, {timeout: 240_000}, async t => {
    const f = await issueFixture(t, undefined, data);
    const project = await perfProject(f.db.pool, key);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin'),($1,$3,'member')", [project.id, f.admin.id, f.member.id]);
    const path = '/projects/' + project.id;
    const catalogue = path + '/components';
    const {rows: [source]} = await f.db.pool.query<{id: string}>(
      'SELECT id FROM project_components WHERE project_id=$1', [project.id],
    );
    assert.ok(source);
    const {id: target} = await response<{id: string}>(await f.request(f.admin, catalogue, 'POST', {
      name: 'Межрегиональная логистика',
    }), 201);
    const {rows: [sample]} = await f.db.pool.query<{numbers: number[]}>(
      `SELECT array_agg(i.number ORDER BY i.id) AS numbers FROM (
         SELECT number,id FROM issues WHERE project_id=$1 AND number%3761=0 ORDER BY id LIMIT 29
       ) i`, [project.id],
    );
    assert.equal(sample?.numbers.length, 29);
    await analyzePerfTables(f.db.pool, mode, tables);
    const begun = performance.now();
    const job = await response<ComponentTransfer>(
      await f.request(f.admin, catalogue + '/' + source.id + '/merge', 'POST', {targetId: target}), 202,
    );
    const acceptedMs = performance.now() - begun;
    const state = async () => (await f.db.pool.query<{state: string; processed: number; total: number}>(
      'SELECT state,processed,total FROM component_transfers WHERE id=$1', [job.transferId],
    )).rows[0]!;
    let progress = await state();
    const startsBy = Date.now() + 8_000;
    while (progress.processed === 0 && progress.state !== 'failed' && Date.now() < startsBy) {
      await delay(25);
      progress = await state();
    }
    assert.equal(progress.state, 'running', JSON.stringify(progress));
    assert.equal(progress.total, volume);
    assert.ok(progress.processed > 0);
    const creates: number[] = [];
    const edits: number[] = [];
    for (const [index, number] of sample.numbers.entries()) {
      const title = 'Проверить накладную перевозчика · ' + index;
      await Promise.all([
        (async () => {
          const start = performance.now();
          const created = await response<Issue & {extensions?: {components?: IssueComponent[]}}>(await f.request(f.member, path + '/issues', 'POST', {
            title, extensions: {components: [target]},
          }), 201);
          if (index >= 4) creates.push(performance.now() - start);
          assert.equal(created.extensions?.components?.[0]?.id, target);
        })(),
        (async () => {
          const start = performance.now();
          const edited = await response<Issue>(await f.request(f.member, '/issues/' + key + '-' + number, 'PATCH', {title}), 200);
          if (index >= 4) edits.push(performance.now() - start);
          assert.equal(edited.title, title);
        })(),
      ]);
      assert.equal((await state()).state, 'running', 'Sample ran outside the active transfer');
    }
    await waitForComponentTransfer(f, catalogue, job.transferId);
    const transferMs = performance.now() - begun;
    const {rows: [checked]} = await f.db.pool.query(
      `SELECT
         (SELECT count(*)::int FROM issue_components WHERE component_id=$1) AS source,
         (SELECT count(*)::int FROM issue_components WHERE component_id=$2) AS target,
         (SELECT count(*)::int FROM issue_history WHERE field='components') AS history,
         (SELECT count(*)::int FROM outbox_events WHERE type='components.changed'
            AND payload->>'componentId'=$1::text AND payload->>'operation'='merged') AS events`, [source.id, target],
    );
    assert.deepEqual(checked, {source: 0, target: volume + sample.numbers.length, history: volume, events: 1});
    assert.deepEqual(await state(), {state: 'completed', processed: volume, total: volume});
    const createP95 = p95(creates);
    const editP95 = p95(edits);
    t.diagnostic(`${mode} run ${run}, ${volume} links, 25 samples: create p95 ${createP95.toFixed(1)} ms, edit p95 ${editP95.toFixed(1)} ms, accepted ${acceptedMs.toFixed(1)} ms, transfer ${(transferMs / 1000).toFixed(1)} s`);
    assert.ok(createP95 < 300, 'Create p95 exceeded 300 ms');
    assert.ok(editP95 < 300, 'Edit p95 exceeded 300 ms');
  });
