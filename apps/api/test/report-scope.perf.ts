import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Issue, ScopeReport } from '@taskcup/shared';
import { maintenanceTransaction } from '../src/core/transaction-settings';
import { perfStatsModes } from './perf-stats';
import { issueFixture, response } from './issues-fixture';

test('Release forecast, remaining release and epic work, and epic progress on 200,000 issues', async t => {
  const f = await issueFixture(t);
  const {rows: [board]} = await f.db.pool.query<{id: string}>('SELECT id FROM boards WHERE project_id=$1', [f.main.id]);
  for (const table of ['issues','issue_history','release_issue_versions','board_sprints'])
    await f.db.pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
  await f.db.pool.query('ANALYZE issues,issue_history,release_issue_versions');
  const {rows: [release]} = await f.db.pool.query<{id: string}>(`
    INSERT INTO release_versions(project_id,name,position,start_date,release_date)
    VALUES($1,'2.4',1,'2025-01-01','2025-06-01') RETURNING id`, [f.main.id]);
  const {rows: [epicType]} = await f.db.pool.query<{id: string}>('SELECT id FROM issue_types WHERE project_id=$1 AND epic', [f.main.id]);
  const epic = await response<Issue>(await f.request(f.admin,f.list,'POST',
    {title:'Эпик терминалов',typeId:epicType!.id}),201);
  await f.db.pool.query("UPDATE issues SET created_at='2025-01-01T00:00Z' WHERE id=$1",[epic.id]);
  const volume = 200_000;
  for (let offset = 0; offset < volume; offset += 10_000) {
    await f.db.pool.query(`
      WITH settings AS (
        SELECT t.id AS type_id,p.id AS priority_id,
          (SELECT id FROM issue_statuses WHERE project_id=$1 AND category='todo' LIMIT 1) AS open_status,
          (SELECT id FROM issue_statuses WHERE project_id=$1 AND category='done' LIMIT 1) AS closed_status
        FROM issue_types t CROSS JOIN issue_priorities p
        WHERE t.project_id=$1 AND t.is_default AND p.is_default
      )
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,labels,created_at,resolved_at,story_points,parent_id)
      SELECT $1,n+1,type_id,CASE WHEN n%2=0 THEN closed_status ELSE open_status END,priority_id,
        'Согласовать поставку для регионального терминала · партия '||n,$2,ARRAY['партия-'||n%24],
        stamp,CASE WHEN n%2=0 THEN stamp+interval '2 days' END,(n%8)+1,CASE WHEN (n+1)%40=5 THEN $5::uuid END
      FROM settings CROSS JOIN generate_series($3::int,$4::int) n
      CROSS JOIN LATERAL (SELECT '2025-01-01T03:00Z'::timestamptz + (n%89)*interval '1 day') dates(stamp)`,
    [f.main.id,f.admin.id,offset+1,offset+10_000,epic.id]);
  }
  await maintenanceTransaction(f.db.pool, async client => {
    await client.query("SET LOCAL enable_nestloop=off; SET LOCAL statement_timeout='300s'");
    await client.query(`INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
      SELECT i.project_id,i.id,'fixVersions',$2 FROM issues i WHERE i.project_id=$1 AND i.number%4=3`, [f.main.id,release!.id]);
    await client.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
      SELECT i.id,$2,'statusId',to_jsonb(o.id),to_jsonb(i.status_id),i.created_at+interval '1 day'
      FROM issues i JOIN issue_statuses o ON o.project_id=i.project_id AND o.category='todo'
      WHERE i.project_id=$1 AND i.number%2=1 AND i.resolved_at IS NOT NULL`, [f.main.id,f.admin.id]);
    await client.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
      SELECT i.id,$2,'storyPoints','1'::jsonb,to_jsonb(i.story_points),i.created_at+interval '12 hours'
      FROM issues i WHERE i.project_id=$1 AND i.number%4=3`, [f.main.id,f.admin.id]);
    for (let s = 0; s < 6; s++) await client.query(`
      INSERT INTO board_sprints(board_id,project_id,name,status,created_at,started_at,completed_at,start_date,end_date)
      VALUES($1,$2,$3,'completed',$4::timestamptz,$4::timestamptz,$4::timestamptz+interval '14 days',$4::timestamptz::date,($4::timestamptz+interval '14 days')::date)`,
    [board!.id,f.main.id,'Спринт '+(s+1),new Date(Date.parse('2025-01-01T00:00Z')+s*14*86_400_000).toISOString()]);
  });
  const url = '/boards/' + board!.id + '/reports';
  const {rows: [small]} = await f.db.pool.query<{id: string}>(`
    INSERT INTO release_versions(project_id,name,position,start_date,release_date)
    VALUES($1,'2.5',2,'2025-01-01','2025-06-01') RETURNING id`, [f.main.id]);
  await maintenanceTransaction(f.db.pool, async client => {
    await client.query("SET LOCAL enable_nestloop=off; SET LOCAL statement_timeout='300s'");
    await client.query(`INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
      SELECT i.project_id,i.id,'fixVersions',$2 FROM issues i WHERE i.project_id=$1 AND i.number%100=7`, [f.main.id,small!.id]);
  });
  const cases = {
    versionReportSmall: '?kind=versionReport&versionId=' + small!.id,
    versionReport: '?kind=versionReport&versionId=' + release!.id,
    versionReportIssues: '?kind=versionReport&unit=issues&versionId=' + release!.id,
    releaseBurndown: '?kind=releaseBurndown&versionId=' + release!.id,
    epicReport: '?kind=epicReport&epicId=' + epic.id,
    epicBurndown: '?kind=epicBurndown&epicId=' + epic.id,
  };
  const expectedScope = {versionReportSmall:10_000,versionReport:250_000,versionReportIssues:50_000,
    releaseBurndown:250_000,epicReport:5_000,epicBurndown:25_000};
  const failures: string[] = [];
  for (const mode of perfStatsModes()) {
    if (mode === 'fresh') await f.db.pool.query('ANALYZE');
    for (const kind of Object.keys(cases) as (keyof typeof cases)[]) {
      for (let run = 1; run <= 3; run++) {
        const times: number[] = [];
        for (let sample = 0; sample < 5; sample++) {
          const start = performance.now();
          const r = await f.request(f.viewer, url + cases[kind]);
          const elapsed = performance.now() - start;
          if (r.status !== 200) {
            t.diagnostic(`${kind} ${mode} run ${run} sample ${sample} → ${r.status} after ${elapsed.toFixed(0)} ms ${(await r.text()).slice(0,120)}`);
            failures.push(`${kind} ${mode} run ${run}: HTTP ${r.status}`);
            times.push(elapsed, elapsed, elapsed, elapsed, elapsed);
            break;
          }
          const report = await r.json() as ScopeReport;
          times.push(performance.now() - start);
          assert.equal(report.totals.scope,expectedScope[kind]);
          assert.equal(report.totals.completed,expectedScope[kind]);
          assert.equal(report.issues.length,500);
          assert.ok(report.truncated);
          if (sample === 0 && run === 1) t.diagnostic(`${kind} ${mode} ${elapsed.toFixed(0)} ms totals ${JSON.stringify(report.totals)} points ${report.points.length} issues ${report.issues.length} truncated ${report.truncated}`);
        }
        times.sort((a,b) => a-b);
        const p95 = times[Math.ceil(0.95*times.length)-1]!;
        t.diagnostic(`${kind} ${mode} run ${run} p95 ${p95.toFixed(1)} ms median ${times[2]!.toFixed(1)} ms`);
        if (p95 >= 300) failures.push(`${kind} ${mode} run ${run}: ${p95.toFixed(1)} ms`);
      }
    }
  }
  assert.deepEqual(failures, []);
});
