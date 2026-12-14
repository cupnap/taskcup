import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CalendarReport, GroupByReport, Page, ReportGroupIssue } from '@taskcup/shared';
import { maintenanceTransaction } from '../src/core/transaction-settings';
import { perfStatsModes } from './perf-stats';
import { issueFixture, response } from './issues-fixture';

test('calendar reports, progress grouping and drilldown stay below 300 ms p95 on 200,000 issues', async t => {
  const f = await issueFixture(t);
  const {rows: [board]} = await f.db.pool.query<{id: string}>('SELECT id FROM boards WHERE project_id=$1', [f.main.id]);
  for (const table of ['issues','issue_history','release_issue_versions'])
    await f.db.pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
  await f.db.pool.query('ANALYZE issues,issue_history,release_issue_versions');
  const {rows: [release]} = await f.db.pool.query<{id: string}>(`
    INSERT INTO release_versions(project_id,name,position,release_date,released)
    VALUES($1,'2.4',1,'2025-03-01',true) RETURNING id`, [f.main.id]);
  const volume = 200_000;
  const batchSize = 10_000;
  for (let offset = 0; offset < volume; offset += batchSize) {
    await f.db.pool.query(`
      WITH settings AS (
        SELECT t.id AS type_id,p.id AS priority_id,
          (SELECT id FROM issue_statuses WHERE project_id=$1 AND category='todo' LIMIT 1) AS open_status,
          (SELECT id FROM issue_statuses WHERE project_id=$1 AND category='done' LIMIT 1) AS closed_status
        FROM issue_types t CROSS JOIN issue_priorities p
        WHERE t.project_id=$1 AND t.is_default AND p.is_default
      )
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,labels,created_at,resolved_at)
      SELECT $1,n,type_id,CASE WHEN n%2=0 THEN closed_status ELSE open_status END,priority_id,
        'Согласовать поставку для регионального терминала · партия '||n,$2,ARRAY['партия-'||n%24],
        stamp,CASE WHEN n%2=0 THEN stamp+interval '2 days' END
      FROM settings CROSS JOIN generate_series($3::int,$4::int) n
      CROSS JOIN LATERAL (SELECT '2025-01-01T03:00Z'::timestamptz + (n%89)*interval '1 day') dates(stamp)`, [f.main.id,f.admin.id,offset+1,offset+batchSize]);
  }
  // The link trigger rebuilds release counters for the whole transition table.
  // Allow a set join during setup, then benchmark with the normal query settings.
  await maintenanceTransaction(f.db.pool, async client => {
    await client.query("SET LOCAL enable_nestloop=off; SET LOCAL statement_timeout='120s'");
    await client.query(`
      INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
      SELECT i.project_id,i.id,'fixVersions',$2
      FROM issues i WHERE i.project_id=$1 AND i.number%4=3`, [f.main.id,release!.id]);
  });
  const url = '/boards/' + board!.id + '/reports';
  const calendar = '&from=2025-01-01&to=2025-03-31';
  const cases = {
    createdResolved: '?kind=createdResolved' + calendar,
    unresolvedTrend: '?kind=createdResolved&unresolved=true&versions=all' + calendar,
    recentlyCreated: '?kind=recentlyCreated' + calendar,
    resolutionTime: '?kind=resolutionTime' + calendar,
    averageAge: '?kind=averageAge' + calendar,
    timeSince: '?kind=timeSince' + calendar,
    groupBy: '?kind=groupBy&field=labels',
    groupVersions: '?kind=groupBy&field=fixVersions',
    groupIssues: '/group-issues?field=labels&limit=20&value=' + encodeURIComponent('партия-7'),
    groupVersionIssues: '/group-issues?field=fixVersions&limit=20&value=2.4',
  };
  const failures: string[] = [];
  for (const mode of perfStatsModes()) {
    if (mode === 'fresh') await f.db.pool.query('ANALYZE');
    for (const [kind, suffix] of Object.entries(cases)) {
      t.diagnostic(`Measuring ${kind} with ${mode} statistics`);
      const path = url + suffix;
      for (let run = 1; run <= 3; run++) {
        const times: number[] = [];
        let cursor: string | undefined;
        for (let sample = 0; sample < 20; sample++) {
          const pagePath = cursor ? path + '&cursor=' + encodeURIComponent(cursor) : path;
          const start = performance.now();
          const report = await response<CalendarReport | GroupByReport | Page<ReportGroupIssue>>(await f.request(f.viewer,pagePath),200);
          times.push(performance.now() - start);
          if ('items' in report) {
            assert.equal(report.items.length,20);
            const first = kind === 'groupIssues' ? 7 + sample * 20 * 24 : 3 + sample * 20 * 4;
            assert.equal(report.items[0]?.key,'SHIP-' + first);
            assert.ok(report.nextCursor);
            cursor = report.nextCursor;
          } else if (report.kind === 'groupBy') {
            assert.equal(report.groups.reduce((sum, group) => sum + group.total, 0),volume);
            if (kind === 'groupVersions') assert.equal(report.groups.find(group => group.value === '2.4')?.total,volume / 4);
          } else {
            assert.equal(report.points.length,90);
            if (kind === 'unresolvedTrend') {
              assert.ok(report.points.at(-1)?.unresolved);
              assert.equal(report.releaseMarkers?.[0]?.name,'2.4');
            }
          }
        }
        times.sort((a,b) => a-b);
        const p95 = times[Math.ceil(0.95*times.length)-1]!;
        t.diagnostic(`${kind} ${mode} run ${run} p95 ${p95.toFixed(1)} ms`);
        if (p95 >= 300) failures.push(`${kind} ${mode} run ${run}: ${p95.toFixed(1)} ms`);
      }
    }
  }
  assert.deepEqual(failures,[],'Reports must fit the 300 ms budget');
});
