import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Dashboard, DashboardWidgetData, Issue } from '@taskcup/shared';
import { maintenanceTransaction } from '../src/core/transaction-settings';
import { issueFixture, response } from './issues-fixture';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';

test('personal and aggregate dashboard gadgets stay under 300 ms p95 on 200,000 issues', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Сверить рейс на центральный склад', labels: ['северный маршрут'], assigneeId: f.member.id,
  }), 201);
  const tables = ['issues', 'issue_votes', 'issue_watchers', 'worklog_entries'];
  await disablePerfAutoAnalyze(f.db.pool, tables);
  await analyzePerfTables(f.db.pool, 'fresh', tables);
  await maintenanceTransaction(f.db.pool, async client => {
    await client.query("SET LOCAL statement_timeout='15min'");
    await client.query(`
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,assignee_id,
        labels,created_at,updated_at,worklog_original)
      SELECT i.project_id,n,i.type_id,CASE WHEN n%3=0 THEN s.id ELSE i.status_id END,i.priority_id,
        'Сверить накладную рейса №' || n,i.author_id,CASE WHEN n%3=0 THEN i.assignee_id END,
        ARRAY[(ARRAY['доставка','ночная смена','возврат','центральный склад'])[1+n%4]],
        now()-(n%120+1)*interval '1 day',now()-n*interval '1 second',3600+n%3600
      FROM issues i JOIN issue_statuses s ON s.project_id=i.project_id AND s.category='in_progress'
      CROSS JOIN generate_series(2,200000) n WHERE i.id=$1`, [issue.id]);
    // Keep foreign-key checks indexed during setup without analyzing the issue table.
    await client.query('SET LOCAL enable_seqscan=off');
    for (const table of ['issue_votes', 'issue_watchers'])
      await client.query(`INSERT INTO ${table}(issue_id,user_id)
        SELECT id,$1 FROM issues WHERE project_id=$2 AND number % 29=0 ON CONFLICT DO NOTHING`, [f.member.id, f.main.id]);
    // The existing rollup trigger joins each statement's transition table to issues.
    await client.query("SET LOCAL enable_nestloop=off; SET LOCAL work_mem='32MB'");
    for (let first = 1; first <= 200_000; first += 20_000) {
      const {rowCount} = await client.query(`
        INSERT INTO worklog_entries(issue_id,author_id,project_id,seconds,started_at,restriction)
        SELECT id,author_id,project_id,900,created_at,CASE WHEN number%3=0 THEN 'role:admin' END
        FROM issues WHERE project_id=$1 AND number BETWEEN $2 AND $3 AND number%5=0`,
      [f.main.id, first, first + 19_999]);
      assert.equal(rowCount, 4_000);
    }
  });
  const source = {kind: 'tql', q: 'project = SHIP AND NOT labels = "возврат" ORDER BY updated DESC'};
  const {id: filterId} = await response<{id: string}>(await f.request(f.member, '/query/filters', 'POST',
    {name: 'Активные рейсы сортировочного центра', q: source.q}), 201);
  await response(await f.request(f.member, '/query/filters/' + filterId, 'PATCH', {favorite: true}), 200);
  const dashboard = await response<Dashboard>(await f.request(f.member, '/dashboards', 'POST', {
    name: 'Грузовые рейсы и обратные накладные',
    widgets: [
      {kind: 'inProgress', source}, {kind: 'watched', source}, {kind: 'voted', source}, {kind: 'labels', source},
      {kind: 'heatMap', field: 'status', source}, {kind: 'workloadPie', field: 'assignee', measure: 'spent', source},
      {kind: 'favoriteFilters'},
    ].map(widget => ({...widget, id: randomUUID(), column: 0})),
  }), 201);
  const urls = dashboard.widgets.map(({id, kind}) => ({kind, url: `/dashboards/${dashboard.id}/widgets/${id}`}));
  for (const mode of perfStatsModes()) {
    await analyzePerfTables(f.db.pool, mode, tables);
    for (const {kind, url} of urls) {
      await t.test(`${mode} ${kind}`, async sample => {
        const failures: string[] = [];
        for (let run = 1; run <= 3; run++) {
          const durations: number[] = [];
          for (let i = 0; i < 20; i++) {
            const at = performance.now();
            const packet = await response<DashboardWidgetData>(await f.request(f.member, url), 200);
            durations.push(performance.now() - at);
            assert.ok(packet.rows.length, kind);
          }
          durations.sort((a,b) => a-b);
          const p95 = durations[18]!;
          const label = `${mode} ${kind} ×${run} p95 ${p95.toFixed(1)} ms`;
          sample.diagnostic(label);
          if (p95 >= 300) failures.push(label);
        }
        assert.deepEqual(failures, []);
      });
    }
  }
});
