import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { DashboardWidgetData } from '@taskcup/shared';
import { maintenanceTransaction } from '../src/core/transaction-settings';
import { issueFixture, response } from './issues-fixture';
import { perfIssues, perfProject } from './perf-datasets';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';

const total = 200_000;
const dataset = perfIssues('GADAGILE', total);
const key = 'GADAGILE';

test('agile dashboard gadgets stay below 300 ms p95 on 200,000 issues with stale and fresh statistics', async t => {
  const f = await issueFixture(t, undefined, dataset);
  const project = await perfProject(f.db.pool, key);
  assert.equal(project.lastNumber, total);
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'admin'),($1,$3,'viewer')",
    [project.id, f.admin.id, f.viewer.id]);
  const tables = ['issues', 'issue_history', 'board_sprint_history', 'release_issue_versions', 'release_version_progress'];
  await disablePerfAutoAnalyze(f.db.pool, tables);

  const {rows: [scrum]} = await f.db.pool.query<{id: string}>('SELECT id FROM boards WHERE project_id=$1', [project.id]);
  const {rows: [kanban]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO boards(project_id,name,kind) VALUES ($1,'Выпуск маршрутов','kanban') RETURNING id", [project.id],
  );
  await f.db.pool.query(
    `WITH columns AS (
      INSERT INTO board_columns(board_id,name,position)
        SELECT $2,c.name,c.position FROM board_columns c WHERE c.board_id=$1 RETURNING id,position
    )
    INSERT INTO board_column_statuses(project_id,board_id,column_id,status_id)
      SELECT s.project_id,$2,new.id,s.status_id
      FROM board_column_statuses s JOIN board_columns old ON old.id=s.column_id
      JOIN columns new USING(position) WHERE s.board_id=$1`, [scrum!.id, kanban!.id],
  );
  const {rows: [sprint]} = await f.db.pool.query<{id: string}>(
    `INSERT INTO board_sprints(board_id,project_id,name,status,started_at,start_date,end_date)
      VALUES ($1,$2,'Ночные отправления','active',now()-interval '2 days',current_date-2,current_date+5) RETURNING id`,
    [scrum!.id, project.id],
  );
  await f.db.pool.query(
    `INSERT INTO board_sprint_history(sprint_id,issue_id,entered_at,start_points)
      SELECT $1,id,now()-interval '3 days',number%8+1 FROM issues WHERE project_id=$2 AND number<=300`, [sprint!.id, project.id],
  );
  const {rows: [version]} = await f.db.pool.query<{id: string}>(
    `INSERT INTO release_versions(project_id,name,start_date,release_date,position)
      VALUES ($1,'Сводный квартальный выпуск',current_date-4,current_date+10,1) RETURNING id`, [project.id],
  );
  const issueBatch = 40_000;
  for (let after = 0; after < total; after += issueBatch) {
    await maintenanceTransaction(f.db.pool, async client => {
      // Use indexed FK checks and a set join for the progress trigger while
      // the issue statistics are stale. These flags end with the setup batch.
      await client.query("SET LOCAL statement_timeout='15min'; SET LOCAL enable_seqscan=off; SET LOCAL enable_nestloop=off");
      const inserted = await client.query(`
        INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
        SELECT project_id,id,'fixVersions',$2 FROM issues
        WHERE project_id=$1 AND number>$3 AND number<=$4 AND number%4=0`,
      [project.id, version!.id, after, after + issueBatch]);
      assert.equal(inserted.rowCount, issueBatch / 4);
    });
  }
  const widgets = [
    {kind: 'daysRemaining', boardId: scrum!.id, sprintId: sprint!.id},
    {kind: 'sprintHealth', boardId: scrum!.id, sprintId: sprint!.id},
    {kind: 'sprintBurndown', boardId: scrum!.id, sprintId: sprint!.id, unit: 'points'},
    {kind: 'agileWallboard', boardId: kanban!.id},
    {kind: 'calendar', source: {kind: 'tql', q: 'project = ' + key}},
    {kind: 'roadMap', projectId: project.id, days: 30},
    {kind: 'versionReport', projectId: project.id, versionId: version!.id},
  ].map(widget => ({...widget, column: 0, id: randomUUID()}));
  const dashboard = await response<{id: string}>(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Контроль пропускной способности', share: {kind: 'all'}, widgets,
  }), 201);
  for (const mode of perfStatsModes()) {
    await analyzePerfTables(f.db.pool, mode, tables);
    for (const widget of widgets) {
      await t.test(mode + ' ' + widget.kind, async test => {
        const path = '/dashboards/' + dashboard.id + '/widgets/' + widget.id;
        const sample = async () => {
          const before = performance.now();
          const data = await response<DashboardWidgetData>(await f.request(f.viewer, path), 200);
          assert.ok(data.rows.length);
          if (widget.kind === 'agileWallboard') {
            const counts = new Map(data.rows.map(({columnId, count}) => [columnId, Number(count)]));
            assert.equal([...counts.values()].reduce((sum, n) => sum + n, 0), total);
          }
          if (widget.kind === 'roadMap' || widget.kind === 'versionReport')
            assert.equal(data.rows.reduce((sum, row) => sum + Number(row.todo) + Number(row.inProgress) + Number(row.done), 0), 50_000);
          return performance.now() - before;
        };
        await sample();
        const samples: number[] = [];
        for (let run = 1; run <= 3; run++) {
          const durations: number[] = [];
          for (let i = 0; i < 20; i++) durations.push(await sample());
          durations.sort((a, b) => a - b);
          const p95 = durations[18]!;
          samples.push(p95);
          test.diagnostic(`run ${run}: p95 ${p95.toFixed(1)} ms`);
        }
        assert.ok(Math.max(...samples) < 300, `highest p95 ${Math.max(...samples).toFixed(1)} ms`);
      });
    }
  }
});
