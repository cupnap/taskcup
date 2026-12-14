import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test, {type TestContext} from 'node:test';
import type {Dashboard, DashboardWidgetData, Issue} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import {issueFixture, response} from './issues-fixture';
import {calendarCases, calendarOracle, readCalendarCase, type CalendarCase} from './dashboard-calendar-cases';
import {buffers, capture, fullSortUnderLimit, nodes, planRelations, scanned, type PlanNode} from './dashboard-calendar-explain';
import {calendarReferenceBuffers} from './fixtures/dashboard-calendar-reference-buffers';

const projectSourceIndexes = new Set([
  'views_project_rank_page', 'issues_project_id_number_key', 'issues_attachment_count', 'issues_by_type',
  'issues_by_project_security_level', 'issues_by_number_project',
]);

function expectedIndex(entry: CalendarCase) {
  if (entry.dateName === 'date') return /customfield.*date|calendar.*date/;
  if (entry.dateName === 'datetime') return /customfield.*time|calendar.*time/;
  if (entry.sourceName === 'tql-label' || entry.sourceName === 'tql-fts')
    return /calendar|labels|query.*(document|search)|dashboard_issue_activity|query_issues_created/;
  return new RegExp('calendar|issues_' + entry.dateName + '|dashboard_issue_activity');
}

function checkPlan(t: TestContext, traces: {plan: PlanNode; uuidArray: number}[], entry: CalendarCase, mode: 'stale' | 'fresh') {
  const label = [entry.sourceName, entry.dateName, entry.windowName].join('/');
  const operations = traces.flatMap(({plan}) => nodes(plan)).filter(node => node['Actual Loops'] > 0);
  const scans = operations.filter(node => planRelations.has(node['Relation Name'] ?? ''));
  const indexes = [...new Set(operations.flatMap(node => node['Index Name'] ?? []))];
  const blocks = traces.reduce((sum, {plan}) => sum + buffers(plan), 0);
  t.diagnostic(`${label}: ${blocks} buffers, ${traces.length} statements | ` + scans.map(node =>
    `${node['Relation Name']} ${node['Node Type']}: ${scanned(node)} rows, ${buffers(node)} buffers`).join(' | ')
    + ' | indexes ' + indexes.join(', '));

  const errors: string[] = [];
  const exactKeys = entry.sourceName === 'tql-keys';
  // The key source also resolves projects for the gadget and for issue visibility.
  const expectedStatements = exactKeys ? 3 : 1;
  if (traces.length !== expectedStatements) errors.push(`${traces.length} statements touching calendar data`);
  if (traces.some(trace => trace.uuidArray > 6)) errors.push('passed a UUID array larger than the project set');
  if (scans.some(node => node['Node Type'] === 'Seq Scan')) errors.push('sequential scan of calendar data');
  const boundedSource = entry.sourceRows !== undefined && operations.some(node => {
    const index = node['Index Name'];
    const condition = node['Index Cond'] ?? '';
    return exactKeys && index === 'issues_project_id_number_key'
      || (index === 'issues_by_labels' || index === 'dashboard_calendar_source_labels') && condition.includes('labels')
      || !!index && projectSourceIndexes.has(index) && condition.includes('project_id');
  });
  if (!boundedSource && !indexes.some(index => expectedIndex(entry).test(index)))
    errors.push('no index for the calendar date range or TQL source');
  if (entry.windowName === 'import-day' && !scans.some(node =>
    node['Node Type'] === 'Index Scan' && node['Index Name'] === 'dashboard_calendar_project_created_day')) {
    errors.push('no ordered project and creation-day scan');
  }
  const createdPage = entry.dateName === 'created' && ['instance', 'tql-big'].includes(entry.sourceName);
  // ANALYZE samples rows at random, so the planner may read the month of updates instead of a 600-row project.
  const updatesWindow = entry.dateName === 'updated' && entry.sourceRows === 600
    && scans.some(node => node['Index Name'] === 'dashboard_calendar_update_day');
  const sourceRows = updatesWindow ? 1_200 : entry.sourceRows ?? (createdPage ? 12_000 : 80_000);
  if (scans.some(node => scanned(node) > sourceRows)) errors.push(`scanned beyond ${sourceRows} source/window rows`);
  if (!['project-or-label', 'big-and-label', 'tql-keys', 'project-uuid-or-label', 'small-and-common-label'].includes(entry.sourceName)) {
    const baseline = calendarReferenceBuffers.get(label)?.[mode === 'stale' ? 0 : 1];
    assert.ok(baseline !== undefined, 'No recorded buffer reference for ' + label);
    if (blocks > (updatesWindow ? 1_500 : baseline + Math.max(50, Math.floor(baseline * 0.02))))
      errors.push(`${blocks} buffers vs ${baseline} recorded`);
  }
  if (entry.windowName === 'empty' && !exactKeys && blocks > 1_000) errors.push(`${blocks} buffers for an empty month`);
  if (entry.sourceRows !== undefined && blocks > 3_500) errors.push(`${blocks} buffers for a narrow source`);
  if (exactKeys && blocks > 1_500) errors.push(`${blocks} buffers for two exact issue keys and their project scopes`);
  if (operations.some(fullSortUnderLimit)) errors.push('sorted the full input under LIMIT');
  return errors.map(error => label + ': ' + error);
}

async function checkCalendarPlans(t: TestContext, batchImport = false) {
  const f = await issueFixture(t);
  const tables = ['issues', 'projects', 'project_members', 'issue_statuses', 'query_documents', 'query_document_issue_rows',
    'release_versions', 'customfield_values'];
  const {rows: extra} = await f.db.pool.query<{table: string}>(`SELECT relname AS "table" FROM pg_class
    WHERE relname='dashboard_calendar_updates' AND relnamespace='public'::regnamespace`);
  tables.push(...extra.map(row => row.table));
  for (const table of tables) await f.db.pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
  await f.db.pool.query('ANALYZE ' + tables.join(','));

  const {cases, projects} = await calendarCases(f, batchImport);
  const {rows: [size]} = await f.db.pool.query<{count: number}>('SELECT count(*)::int AS count FROM issues');
  assert.equal(size?.count, 200_000);
  const openapi = await response<{paths: Record<string, {get?: {responses: Record<string, unknown>}}>}>(
    await fetch(f.base + '/openapi.json'), 200,
  );
  assert.ok(openapi.paths['/dashboards/{dashboardId}/data']?.get?.responses['503']);
  const expected = new Map<CalendarCase, Awaited<ReturnType<typeof calendarOracle>>>();
  for (const entry of cases) {
    const oracle = await calendarOracle(f, entry, projects);
    expected.set(entry, oracle);
    if (entry.windowName === 'empty' || entry.windowName === 'source-empty') {
      assert.deepEqual(oracle, {rows: [], truncated: false});
    } else if (entry.windowName === 'import-day') {
      assert.deepEqual([oracle.rows.length, oracle.truncated], [200, true]);
    } else if (entry.windowName === 'peak' && entry.dateName === 'due') {
      if (entry.sourceName === 'instance') assert.deepEqual([oracle.rows.length, oracle.truncated], [200, true]);
      if (entry.sourceName === 'small') assert.ok(oracle.rows.length > 0 && !oracle.truncated);
    }
  }

  const observe = capture(t);
  for (const mode of ['stale', 'fresh'] as const) await t.test(mode + ' statistics', async t => {
    if (mode === 'fresh') await f.db.pool.query('ANALYZE ' + tables.join(','));
    const failures: string[] = [];
    for (const entry of cases) {
    const label = [entry.sourceName, entry.dateName, entry.windowName].join('/');
      try {
        const {data, plans} = await observe(() => readCalendarCase(f, entry));
        assert.deepEqual({rows: data.rows.map(({id, key, day}) => ({id, key, day})),
          truncated: Boolean(data.truncated)}, expected.get(entry), label);
        failures.push(...checkPlan(t, plans, entry, mode));
      } catch (error) {
        failures.push(`${label}: ${String(error)}`);
      }
    }
    assert.deepEqual(failures, []);
  });
}

test('Calendar plans intersect visible sources with date windows on 200,000 issues', t => checkCalendarPlans(t));
test('Created calendar pages bound reads after a 15,000-issue import at one timestamp', t => checkCalendarPlans(t, true));

test('Created calendar keeps both occurrences of a local midnight that crosses a month boundary', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE users SET time_zone='America/St_Johns' WHERE id=$1", [f.member.id]);
  // On this date the clock returned from 00:01 November 1 to 23:01 October 31.
  const moments = ['02:29', '02:30', '02:31', '03:30'];
  const keys: string[] = [];
  for (const moment of moments) {
    const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Ночная поставка в ' + moment}), 201);
    await f.db.pool.query('UPDATE issues SET created_at=$2::timestamptz WHERE id=$1', [issue.id, '2009-11-01T' + moment + ':00Z']);
    keys.push(issue.key);
  }
  const widget = {id: randomUUID(), kind: 'calendar', column: 0, dateField: 'created',
    source: {kind: 'tql', q: ''}, includeVersions: false};
  const dashboard = await response<Dashboard>(await f.request(f.member, '/dashboards', 'POST',
    {name: 'Ночная смена при переводе часов', widgets: [widget]}), 201);
  for (const [month, day, expected] of [['2009-10', '31', [keys[0], keys[2]]], ['2009-11', '01', [keys[1], keys[3]]]] as const) {
    const url = `/dashboards/${dashboard.id}/widgets/${widget.id}?month=${month}`;
    const data = await response<DashboardWidgetData>(await f.request(f.member, url), 200);
    assert.deepEqual(data.rows.map(row => [row.key, row.day]), expected.map(key => [key, `${month}-${day}`]));
    assert.equal(Boolean(data.truncated), false);
  }
});

test('Calendar indexing preserves HOT for issue edits in the same UTC day', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('ALTER TABLE issues SET (fillfactor=80)');
  await seedPerfIssues(f.db.pool, 'SMALL', 600);
  const writer = await f.db.pool.connect();
  try {
    await writer.query('BEGIN');
    const {rows: [result]} = await writer.query<{ 'QUERY PLAN': {Plan: PlanNode}[] }>(`
      EXPLAIN (ANALYZE, WAL, TIMING OFF, SUMMARY OFF, FORMAT JSON)
      UPDATE issues SET updated_at=updated_at+interval '1 second'
      WHERE project_id=(SELECT id FROM projects WHERE key='SMALL') AND number<=100
        AND (updated_at AT TIME ZONE 'UTC')::time < time '23:59:59'`);
    const {rows: [stats]} = await writer.query<{updated: number; hot: number}>(`
      SELECT pg_stat_get_xact_tuples_updated('issues'::regclass)::int AS updated,
        pg_stat_get_xact_tuples_hot_updated('issues'::regclass)::int AS hot`);
    const wal = result!['QUERY PLAN'][0]!.Plan;
    t.diagnostic(`Same-UTC-day timestamp edits: HOT ${stats!.hot}/${stats!.updated}, WAL ${wal['WAL Bytes']} bytes,
      ${wal['WAL Records']} records, ${wal['WAL FPI']} full-page images`);
    assert.ok(stats!.updated > 0 && stats!.hot > 0, 'same-day timestamp edits can still use HOT');
    const {rows: [projectionTable]} = await writer.query<{installed: boolean}>(
      "SELECT to_regclass('dashboard_calendar_updates') IS NOT NULL AS installed",
    );
    if (projectionTable?.installed) {
      const {rows: [projection]} = await writer.query<{updated: number}>(`
        SELECT pg_stat_get_xact_tuples_updated('dashboard_calendar_updates'::regclass)::int AS updated`);
      assert.equal(projection!.updated, 0, 'same-day timestamp edits leave the date index untouched');
    }
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
});
