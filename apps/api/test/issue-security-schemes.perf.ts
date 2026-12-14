import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {Issue, IssueSecurityAssociation, IssueSecurityMigration, IssueSecurityScheme} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const tables = ['issues', 'issue_history', 'permission_levels'];
const count = 200_000;
const admin = '/admin/issue-security-schemes';
const sourceName = 'Договорные документы до объединения';
const projectKey = 'SECPERF';
const dataset: TestDataset = {
  name: 'securitytransfer200k',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    const project = await seedPerfIssues(pool, projectKey, count, {analyze: false});
    const {rows: [level]} = await pool.query<{id: string}>(
      'INSERT INTO permission_levels(project_id,name,principals) VALUES($1,$2,ARRAY[$3]) RETURNING id',
      [project.id, sourceName, 'role:admin'],
    );
    await pool.query('UPDATE issues SET security_level_id=$2 WHERE project_id=$1', [project.id, level!.id]);
  },
};
const percentile = (samples: number[]) => samples.sort((a, b) => a - b)[Math.ceil(samples.length * .95) - 1]!;

for (const mode of perfStatsModes()) test('200,000 security levels migrate while the project remains writable (' + mode + ')', async t => {
  for (let run = 1; run <= 3; run++) await t.test('security migration ' + run, async sample => {
    const f = await issueFixture(sample, undefined, dataset);
    const project = await perfProject(f.db.pool, projectKey);
    await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')", [project.id, f.admin.id]);
    const {rows: [source]} = await f.db.pool.query<{id: string}>(
      'SELECT id FROM permission_levels WHERE project_id=$1 AND name=$2', [project.id, sourceName],
    );
    await analyzePerfTables(f.db.pool, mode, tables);
    const target = {id: randomUUID(), name: 'Согласование договоров', principals: ['role:admin']};
    const scheme = await response<IssueSecurityScheme>(await f.request(f.admin, admin, 'POST', {
      name: 'Юридическое сопровождение грузов', description: '', levels: [target], defaultLevelId: null,
    }), 201);
    const path = '/projects/' + project.id + '/permission-levels/scheme';
    const list = '/projects/' + project.id + '/issues';
    const start = performance.now();
    const association = await response<IssueSecurityAssociation>(await f.request(f.admin, path, 'PUT', {
      schemeId: scheme.id, replacements: {[source!.id]: target.id},
    }), 200);
    const accepted = performance.now() - start;
    assert.ok(association.migrationId);
    const status = () => f.request(f.admin, admin + '/migrations/' + association.migrationId)
      .then(res => response<IssueSecurityMigration>(res, 200));
    const deadline = start + 150_000;
    const progress = async () => {
      const current = await status();
      assert.notEqual(current.state, 'failed');
      assert.ok(performance.now() < deadline, 'Security migration reached its test deadline');
      return current;
    };
    while (!(await progress()).processed) await delay(20);
    const creates: number[] = [];
    const edits: number[] = [];
    const queries = {
      equal: `project = ${projectKey} AND level = "${target.name}" ORDER BY level ASC, rank DESC`,
      unequal: `project = ${projectKey} AND level != "Архив закрытых поставок" ORDER BY level DESC`,
      empty: `project = ${projectKey} AND level IS EMPTY ORDER BY level ASC`,
    };
    async function measure(query: string, expectedCount: number) {
      const started = performance.now();
      const result = await response<{count: number; items: unknown[]}>(await f.request(f.admin,
        '/query/search?' + new URLSearchParams({q: query, limit: '50'})), 200);
      assert.equal(result.count, expectedCount, query);
      assert.equal(result.items.length, Math.min(50, expectedCount), query);
      return performance.now() - started;
    }
    const during = {equal: [] as number[], unequal: [] as number[], empty: [] as number[]};
    let overlapping = 0;
    for (let i = 0; i < 24; i++) {
      const running = (await progress()).state === 'running';
      const creating = performance.now();
      const issue = await response<Issue>(await f.request(f.admin, list, 'POST',
        {title: 'Проверить поступивший договор № ' + i}), 201);
      const created = performance.now() - creating;
      const editing = performance.now();
      const updated = await response<Issue>(await f.request(f.admin, '/issues/' + issue.key, 'PATCH',
        {title: 'Уточнить данные отправителя № ' + i}), 200);
      const edited = performance.now() - editing;
      assert.equal(updated.id, issue.id);
      if (i >= 4) {
        creates.push(created);
        edits.push(edited);
      }
      const queriesStartedRunning = running && (await progress()).state === 'running';
      const timings = {
        equal: await measure(queries.equal, count),
        unequal: await measure(queries.unequal, count),
        empty: await measure(queries.empty, i + 1),
      };
      if (queriesStartedRunning && (await progress()).state === 'running') {
        overlapping++;
        if (i >= 4) for (const key of Object.keys(during) as (keyof typeof during)[]) during[key].push(timings[key]);
      }
    }
    let current = await progress();
    while (current.state !== 'completed') {
      await delay(100);
      current = await progress();
    }
    const after = {equal: [] as number[], unequal: [] as number[], empty: [] as number[]};
    const lists: number[] = [];
    const cards: number[] = [];
    for (let i = 0; i < 20; i++) {
      after.equal.push(await measure(queries.equal, count));
      after.unequal.push(await measure(queries.unequal, count));
      after.empty.push(await measure(queries.empty, 24));
      const listing = performance.now();
      await response(await f.request(f.admin, list + '?limit=50'), 200);
      lists.push(performance.now() - listing);
      const reading = performance.now();
      await response(await f.request(f.admin, '/issues/' + projectKey + '-' + (1 + i * 7919)), 200);
      cards.push(performance.now() - reading);
    }
    const listP95 = percentile(lists);
    const cardP95 = percentile(cards);
    sample.diagnostic(`${mode} run ${run} list p95 ${listP95.toFixed(1)}ms, card p95 ${cardP95.toFixed(1)}ms`);
    const checks = [];
    for (const [phase, timings] of Object.entries({during, after})) {
      const p95 = Object.fromEntries(Object.entries(timings).map(([key, values]) => [key, +percentile(values).toFixed(1)]));
      sample.diagnostic(`${mode} run ${run} TQL ${phase} p95 (ms) ${JSON.stringify(p95)}`);
      checks.push({phase, p95});
    }
    for (const {phase, p95} of checks) {
      assert.ok(Object.values(p95).every(ms => ms < 300), `Level filters and ordering ${phase} the transfer have p95 < 300 ms`);
    }
    const createP95 = percentile(creates);
    const editP95 = percentile(edits);
    sample.diagnostic(`${mode} run ${run} accepted ${accepted.toFixed(1)}ms, created p95 ${createP95.toFixed(1)}ms, edited p95 ${editP95.toFixed(1)}ms, completed in ${((performance.now() - start) / 1000).toFixed(1)}s`);
    assert.ok(listP95 < 300 && cardP95 < 100, 'Issue list and card p95 stay within their budgets');
    assert.ok(overlapping > 10, 'Measure writes while the migration is running');
    assert.ok(createP95 < 300 && editP95 < 300, 'Create and edit p95 are both below 300 ms');
    assert.equal(current.processed, count);
    const {rows: [result]} = await f.db.pool.query<{old: number; history: number; events: number}>(
      `SELECT
         (SELECT count(*)::int FROM issues WHERE security_level_id=$1) AS old,
         (SELECT count(*)::int FROM issue_history WHERE field='securityLevelId' AND old_value=to_jsonb($1::uuid)) AS history,
         (SELECT count(*)::int FROM outbox_events WHERE type='permission-levels.scheme.changed'
           AND payload->>'schemeId'=$2 AND payload->>'operation'='attached') AS events`, [source!.id, scheme.id],
    );
    assert.deepEqual(result, {old: 0, history: count, events: 1});
  });
});
