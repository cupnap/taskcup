import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Dashboard, DashboardWidgetData } from '@taskcup/shared';
import { seedPerfIssues } from '../src/seed-perf';
import type { TestDataset } from './harness';
import { issueFixture, response } from './issues-fixture';
import { perfSources } from './perf-datasets';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';

const tables = ['issues', 'issue_history', 'issue_comments', 'projects', 'users', 'project_members', 'issue_statuses'];
const dataset: TestDataset = {
  name: 'dashboardanalytics200k',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    await pool.query('ANALYZE ' + tables.join(','));
    const project = await seedPerfIssues(pool, 'AGING', 200_000, {analyze: false});
    const {rows: [responder]} = await pool.query<{id: string}>(
      "INSERT INTO users(name,email) VALUES ('Куратор Проверок','route-coordinator@example.test') RETURNING id",
    );
    await pool.query(`
      INSERT INTO issue_comments(issue_id,author_id,body,created_at)
      SELECT i.id,$2,'Подтвердили время приёмки и подготовили дополнительную накладную.',
        i.created_at+interval '45 minutes'
      FROM issues i WHERE project_id=$1 AND number%11=0 AND created_at<now()-interval '45 minutes'`,
    [project.id, responder!.id]);
    await pool.query(`
      INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
      SELECT i.id,i.author_id,'statusId',to_jsonb(s.id),to_jsonb(i.status_id),i.created_at
      FROM issues i JOIN issue_statuses s ON s.project_id=i.project_id AND s.category='in_progress'
      WHERE i.project_id=$1 AND i.resolved_at IS NOT NULL AND i.number%5=0`, [project.id]);
  },
};

for (const mode of perfStatsModes()) test('dashboard analytics on 200,000 issues stay under 300 ms p95 (' + mode + ' statistics)', async t => {
  const f = await issueFixture(t, undefined, dataset);
  const {rows: [project]} = await f.db.pool.query<{id: string; status: string}>(`
    SELECT p.id,s.id AS status FROM projects p JOIN issue_statuses s ON s.project_id=p.id
    WHERE p.key='AGING' AND s.category='in_progress'`);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member'),($1,$3,'viewer')", [project!.id, f.admin.id, f.member.id]);
  await analyzePerfTables(f.db.pool, mode, tables);
  const q = 'project = AGING AND NOT labels = "эксплуатация" ORDER BY created DESC';
  const searchPath = '/query/search?' + new URLSearchParams({q, limit: '50'});
  const source = {kind: 'tql', q};
  const period = { days: 180, interval: 'week' };
  const widgets = [
    { kind: 'averageAge', ...period },
    { kind: 'averageTimeInStatus', ...period, statusId: project!.status },
    { kind: 'averageTimesInStatus', ...period, statusId: project!.status },
    { kind: 'bubble', days: 90, sizeBy: 'participants' },
    { kind: 'recentlyCreated', ...period },
    { kind: 'resolutionTime', ...period },
    { kind: 'timeSince', ...period, dateField: 'due' },
    { kind: 'timeToFirstResponse', ...period },
  ].map(widget => ({ ...widget, id: randomUUID(), column: 0, source }));
  const dashboard = await response<Dashboard>(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Аналитика доставки за полгода', share: {kind: 'all'}, widgets,
  }), 201);
  const cases = [{
    name: 'broad TQL search',
    async request() {
      const search = await response<{items: unknown[]}>(await f.request(f.member, searchPath), 200);
      assert.equal(search.items.length, 50);
    },
  }, ...widgets.map(widget => ({
    name: widget.kind,
    async request() {
      const path = '/dashboards/' + dashboard.id + '/widgets/' + widget.id;
      const result = await response<DashboardWidgetData>(await f.request(f.member, path), 200);
      assert.ok(!result.error && result.rows.length);
      assert.ok(result.rows.some(row => Number(row.count ?? row.created ?? row.comments) > 0));
    },
  }))];
  const breaches: string[] = [];
  for (const scenario of cases) {
    await scenario.request();
    for (let run = 1; run <= 3; run++) {
      const durations: number[] = [];
      for (let sample = 0; sample < 20; sample++) {
        const start = performance.now();
        await scenario.request();
        durations.push(performance.now() - start);
      }
      durations.sort((a, b) => a - b);
      const p95 = durations[18]!;
      const result = scenario.name + ' run ' + run + ' p95 ' + p95.toFixed(1) + ' ms';
      t.diagnostic(result);
      if (p95 >= 300) breaches.push(result);
    }
  }
  assert.deepEqual(breaches, []);
});
