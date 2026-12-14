import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue, Page, ViewsActivityEntry, ViewsSummary} from '@taskcup/shared';
import {Pool} from 'pg';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';
import {issueFixture, response} from './issues-fixture';

const tables = ['issues', 'issue_comments', 'issue_history'];
const projectKey = 'P18LOAD';
const issueCount = 200_000;
const dataset: TestDataset = {
  name: 'activity200k',
  sources: [__filename, ...perfSources],
  async build(db) {
    const seed = new Pool({
      ...db.options,
      options: '-c transaction_timeout=15min -c statement_timeout=15min',
    });
    try {
      await disablePerfAutoAnalyze(seed, tables);
      await seedPerfIssues(seed, projectKey, issueCount, {analyze: false});
    } finally {
      await seed.end();
    }
  },
};

async function p95(run: () => Promise<void>) {
  const times: number[] = [];
  for (let index = 0; index < 24; index++) {
    const start = performance.now();
    await run();
    if (index >= 4) times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return times[Math.ceil(times.length * 0.95) - 1]!;
}

for (const mode of perfStatsModes()) test('project summary at 200,000 issues and streams at 10,000 events with 9,000 restricted (' + mode + ')', async t => {
  const f = await issueFixture(t, undefined, dataset);
  await disablePerfAutoAnalyze(f.db.pool, tables);
  const project = await perfProject(f.db.pool, projectKey);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [project.id, f.viewer.id]);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Календарь отгрузок по региональным складам',
  }), 201);
  const protectedIssue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Проверка внутренних условий договора перевозки',
  }), 201);
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Условия договора', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + protectedIssue.key + '/security', 'PUT', {levelId: level.id}), 204);
  await f.db.pool.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
    SELECT CASE WHEN n<=1000 THEN $1::uuid ELSE $2::uuid END,$3,'title',to_jsonb('Передать на склад'::text),
      to_jsonb('Согласовать время поставки №' || n),now()-(10001-n)*interval '1 second'
    FROM generate_series(1,10000) n`, [issue.id, protectedIssue.id, f.member.id]);
  await analyzePerfTables(f.db.pool, mode, tables);
  const summaryPath = '/projects/' + project.id + '/views/summary';
  const activityPath = '/projects/' + f.main.id + '/views/activity?limit=50';
  const userPath = '/views/activity?limit=50&personId=' + f.member.id;
  for (let repeat = 1; repeat <= 3; repeat++) {
    await t.test('run ' + repeat, async sample => {
      const summary = await p95(async () => {
        const result = await response<ViewsSummary>(await f.request(f.viewer, summaryPath), 200);
        assert.equal(result.total, issueCount);
        assert.ok(result.status.length > 1);
      });
      sample.diagnostic(`summary p95 ${summary.toFixed(2)} ms`);
      async function stream(path: string) {
        return p95(async () => {
          const result = await response<Page<ViewsActivityEntry>>(await f.request(f.viewer, path), 200);
          assert.equal(result.items.length, 50);
          assert.ok(result.items.every(item => item.issueId === issue.id));
        });
      }
      const projectStream = await stream(activityPath);
      sample.diagnostic(`project activity p95 ${projectStream.toFixed(2)} ms`);
      const userStream = await stream(userPath);
      sample.diagnostic(`user activity p95 ${userStream.toFixed(2)} ms`);
      assert.ok(summary < 300, 'Project summary must stay below 300 ms p95');
      assert.ok(projectStream < 100, 'Project activity must stay below 100 ms p95');
      assert.ok(userStream < 100, 'User activity must stay below 100 ms p95');
    });
  }
});
