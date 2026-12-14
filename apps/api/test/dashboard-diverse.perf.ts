import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  dashboardParallelGadgets, dashboardWidgetSchema, dashboardWidgetSourceSchema,
  type Dashboard, type DashboardWidgetData, type DashboardWidgetSource,
} from '@taskcup/shared';
import { maintenanceTransaction } from '../src/core/transaction-settings';
import { seedPerfIssues } from '../src/seed-perf';
import type { TestDataset } from './harness';
import { issueFixture, response } from './issues-fixture';
import { perfSources } from './perf-datasets';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';

const tables = [
  'issues', 'issue_history', 'issue_comments', 'projects', 'users', 'project_members', 'issue_statuses',
  'issue_votes', 'issue_watchers', 'query_saved_filters', 'query_filter_preferences', 'query_documents',
  'query_document_issue_rows', 'worklog_entries',
];
const projectSizes = {AGING: 120_000, ROUTE: 80_000};
type Project = keyof typeof projectSizes;

// Due dates and calendar months are laid out around a fixed day of the run's
// month, so every run of the month measures the same calendar distribution.
const started = new Date();
const monthAfter = (months: number) =>
  new Date(Date.UTC(started.getUTCFullYear(), started.getUTCMonth() + months, 1)).toISOString().slice(0, 7);
const fixedToday = monthAfter(0) + '-15';
const peakMonth = monthAfter(3);
const calendarMonths = [
  {name: 'current month', month: monthAfter(0)},
  {name: 'due dates outside the source', month: monthAfter(2)},
  {name: 'due date peak', month: peakMonth},
  {name: 'month without issues', month: monthAfter(6)},
];

const dataset: TestDataset = {
  name: 'diverse200k' + monthAfter(0).replace('-', ''),
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    await pool.query('ANALYZE ' + tables.join(','));
    const dates = {analyze: false, today: fixedToday, duePeakMonth: peakMonth};
    const aging = await seedPerfIssues(pool, 'AGING', projectSizes.AGING, dates);
    const route = await seedPerfIssues(pool, 'ROUTE', projectSizes.ROUTE, dates);
    await maintenanceTransaction(pool, async client => {
      await client.query("SET LOCAL statement_timeout='15min'");
      const {rows: [responder]} = await client.query<{id: string}>(
        "INSERT INTO users(name,email) VALUES ('Куратор Проверок','route-coordinator@example.test') RETURNING id",
      );
      for (const project of [aging, route]) {
        await client.query(
          `INSERT INTO issue_comments(issue_id,author_id,body,created_at)
           SELECT i.id,$2,'Подтвердили время приёмки.',i.created_at+interval '45 minutes'
           FROM issues i WHERE project_id=$1 AND number%11=0 AND created_at<now()-interval '45 minutes'`,
          [project.id, responder!.id],
        );
        await client.query(
          `INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
           SELECT i.id,i.author_id,'statusId',to_jsonb(s.id),to_jsonb(i.status_id),i.resolved_at
           FROM issues i JOIN issue_statuses s ON s.project_id=i.project_id AND s.category='in_progress'
           WHERE i.project_id=$1 AND i.resolved_at IS NOT NULL AND i.number%5=0`, [project.id],
        );
        await client.query(
          `UPDATE issues SET labels=array_append(labels,'особый груз'),worklog_original=1800+number%3600,
              worklog_remaining=900+number%1800 WHERE project_id=$1 AND number%379=0`, [project.id],
        );
      }
    });
  },
};

const savedFilterQuery = 'project = AGING AND labels = "склад" ORDER BY created DESC';

function variants(filterId: string): {name: string; source: DashboardWidgetSource; statusProject: Project}[] {
  return [
    {name: 'multi-project status and age', source: {kind: 'tql',
      q: 'project in (AGING, ROUTE) AND statusCategory != done AND created >= -12w ORDER BY updated DESC'}, statusProject: 'AGING'},
    {name: 'current user', source: {kind: 'tql', q: 'assignee = currentUser() ORDER BY priority DESC'}, statusProject: 'AGING'},
    {name: 'smaller project due date', source: {kind: 'tql',
      q: 'project = ROUTE AND due < startOfMonth("+14d") ORDER BY due'}, statusProject: 'ROUTE'},
    {name: 'full text and age', source: {kind: 'tql',
      q: 'text ~ "накладную" AND created >= -8w ORDER BY created DESC'}, statusProject: 'AGING'},
    {name: 'saved filter', source: {kind: 'filter', id: filterId}, statusProject: 'AGING'},
    {name: 'resolution date', source: {kind: 'tql', q: 'resolved >= -30d ORDER BY resolved DESC'}, statusProject: 'AGING'},
    {name: 'labels and updated date', source: {kind: 'tql',
      q: 'labels in ("доставка", "особый груз") AND updated >= -6w'}, statusProject: 'AGING'},
    {name: 'smaller project rank', source: {kind: 'tql', q: 'project = ROUTE ORDER BY rank'}, statusProject: 'ROUTE'},
    {name: 'status category across projects', source: {kind: 'tql', q: 'statusCategory = in_progress ORDER BY created'}, statusProject: 'AGING'},
  ];
}

const period = {days: 180, interval: 'week'};
const gadgets = [
  {kind: 'averageAge', ...period}, {kind: 'averageTimeInStatus', ...period},
  {kind: 'averageTimesInStatus', ...period}, {kind: 'bubble', days: 90, sizeBy: 'participants'},
  {kind: 'recentlyCreated', ...period}, {kind: 'resolutionTime', ...period},
  {kind: 'timeSince', ...period, dateField: 'due'}, {kind: 'timeToFirstResponse', ...period},
  {kind: 'labels'}, {kind: 'heatMap', field: 'assignee'}, {kind: 'workloadPie', field: 'status', measure: 'remaining'},
  {kind: 'inProgress'}, {kind: 'voted'}, {kind: 'watched'}, {kind: 'calendar'},
  {kind: 'distribution', field: 'status', chart: 'pie'}, {kind: 'createdResolved', days: 30, interval: 'day'},
  {kind: 'results', fields: ['key', 'title', 'status']}, {kind: 'assigned'}, {kind: 'activity'},
  {kind: 'matrix', first: 'priority', second: 'status'},
];
const statusGadgets = new Set(['averageTimeInStatus', 'averageTimesInStatus']);
const analyticalGadgets = new Set(['averageAge', ...statusGadgets, 'bubble', 'recentlyCreated']);
const sampleCount = 20;

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type DashboardCase = {dashboard: Dashboard; names: string[]};
type Read = {index: number; key: string; suffix: string; analytical: boolean};

async function setup(f: Fixture, mode: ReturnType<typeof perfStatsModes>[number]) {
  const {rows: projects} = await f.db.pool.query<{id: string; key: Project; status: string; issues: number}>(`
    SELECT p.id,p.key,s.id AS status,(SELECT count(*)::int FROM issues i WHERE i.project_id=p.id) AS issues
    FROM projects p JOIN issue_statuses s ON s.project_id=p.id AND s.category='in_progress'
    WHERE p.key IN ('AGING','ROUTE') ORDER BY p.key`);
  assert.deepEqual(Object.fromEntries(projects.map(p => [p.key, p.issues])), projectSizes);
  const {rows: dueMonths} = await f.db.pool.query<{month: string; issues: number}>(
    `SELECT m.month,(SELECT count(*)::int FROM issues WHERE due_date>=(m.month||'-01')::date
       AND due_date<((m.month||'-01')::date+interval '1 month')::date) AS issues FROM unnest($1::text[]) m(month)`,
    [calendarMonths.map(({month}) => month)],
  );
  const [current, outside, peak, empty] = dueMonths.map(({issues}) => issues);
  assert.ok(current! > 30_000 && outside! > 10_000 && outside! < current! && peak === 60_000 && empty === 0,
    JSON.stringify(dueMonths));
  for (const project of projects)
    await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member')", [project.id, f.member.id]);
  await maintenanceTransaction(f.db.pool, async client => {
    await client.query("SET LOCAL statement_timeout='15min'");
    for (const table of ['issue_votes', 'issue_watchers'])
      await client.query(
        `INSERT INTO ${table}(issue_id,user_id) SELECT id,$1 FROM issues WHERE number%47=1 AND number<=20000`,
        [f.member.id],
      );
    await client.query('UPDATE issues SET assignee_id=$1 WHERE number%43=1', [f.member.id]);
  });
  const filter = await response<{id: string}>(await f.request(f.member, '/query/filters', 'POST', {
    name: 'Приёмка на складе', q: savedFilterQuery, share: {kind: 'private'},
  }), 201);
  await analyzePerfTables(f.db.pool, mode, tables);
  const sources = variants(filter.id);
  const statuses = new Map(projects.map(p => [p.key, p.status]));
  assert.deepEqual(
    new Set(gadgets.map(gadget => gadget.kind)),
    new Set(dashboardWidgetSchema.options
      .filter(schema => schema.shape.source === dashboardWidgetSourceSchema).map(schema => schema.shape.kind.value)),
  );
  assert.equal(gadgets.length, 21);
  assert.equal(sources.length, 9);
  const layouts: DashboardCase[] = [];
  for (const shift of sources.keys()) {
    // Each kind receives all nine sources over the nine rotations, while each
    // opening still mixes the workloads of a dashboard configured by a user.
    const options = gadgets.map((_, index) => sources[(index + shift) % sources.length]!);
    const widgets = gadgets.map((gadget, index) => {
      const {source, statusProject} = options[index]!;
      // Status identifiers are project-specific. Use ROUTE's workflow for the
      // ROUTE-only sources and AGING's workflow where the source permits it.
      const status = statusGadgets.has(gadget.kind) ? {statusId: statuses.get(statusProject)!} : {};
      return {...gadget, ...status, source, id: randomUUID(), column: index % 3};
    });
    const dashboard = await response<Dashboard>(await f.request(f.member, '/dashboards', 'POST', {
      name: 'Графики приёмки и отправлений · ' + (shift + 1), columns: 3, widgets,
    }), 201);
    assert.deepEqual(dashboard.widgets.map(widget => widget.id), widgets.map(widget => widget.id));
    layouts.push({dashboard, names: options.map(option => option.name)});
  }
  await checkCalendars(f, layouts, sources);
  return layouts;
}

// Each calendar month must list the same issues as a search of its source
// restricted to that month, so a fast path cannot skip matching issues.
async function checkCalendars(f: Fixture, layouts: DashboardCase[], sources: ReturnType<typeof variants>) {
  for (const {dashboard, names} of layouts) {
    const index = dashboard.widgets.findIndex(widget => widget.kind === 'calendar');
    const widget = dashboard.widgets[index]!;
    const source = sources.find(({name}) => name === names[index])!.source;
    const where = (source.kind === 'tql' ? source.q : savedFilterQuery).split(/ ORDER BY /i)[0];
    for (const {month} of calendarMonths) {
      const next = new Date(Date.parse(month + '-01T00:00:00Z'));
      next.setUTCMonth(next.getUTCMonth() + 1);
      const q = `(${where}) AND due >= "${month}-01" AND due < "${next.toISOString().slice(0, 10)}"`;
      const {count} = await response<{count: number}>(await f.request(f.member, '/query/count?' + new URLSearchParams({q})), 200);
      const data = await response<DashboardWidgetData>(
        await f.request(f.member, '/dashboards/' + dashboard.id + '/widgets/' + widget.id + '?month=' + month), 200);
      const issues = data.rows.filter(row => row.kind === 'issue');
      assert.deepEqual([issues.length, data.truncated], [Math.min(count, 200), count > 200], names[index] + ' ' + month);
      assert.ok(issues.every(row => String(row.day).startsWith(month)));
    }
  }
}

function p95(samples: number[]) {
  return [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1]!;
}

for (const mode of perfStatsModes()) test('21 dashboard gadgets across nine TQL shapes and four calendar months on 200,000 issues (' + mode + ')', async t => {
  const f = await issueFixture(t, undefined, dataset);
  const layouts = await setup(f, mode);
  const failures: string[] = [];
  for (let run = 1; run <= 3; run++) {
    const measured = new Map<string, number>();
    const statusTimings: number[] = [];
    for (const {dashboard, names} of layouts) {
      const url = '/dashboards/' + dashboard.id;
      const reads: Read[] = dashboard.widgets.flatMap((widget, index) => {
        const key = `${widget.kind} [${names[index]}]`;
        const read = {index, key, suffix: '', analytical: analyticalGadgets.has(widget.kind)};
        return widget.kind === 'calendar' ? [read, ...calendarMonths.map(({name, month}) =>
          ({...read, key: `${key} ${name} ${month}`, suffix: '?month=' + month}))] : [read];
      });
      const samples = reads.map(() => [] as number[]);
      for (let sample = 0; sample < sampleCount; sample++) {
        const opened = await response<Dashboard>(await f.request(f.member, url), 200);
        const queue = reads.entries();
        await Promise.all(Array.from({length: dashboardParallelGadgets}, async () => {
          for (const [position, {index, key, suffix}] of queue) {
            const widget = opened.widgets[index]!;
            const start = performance.now();
            const res = await f.request(f.member, url + '/widgets/' + widget.id + suffix);
            const data = await res.json() as DashboardWidgetData;
            samples[position]!.push(performance.now() - start);
            if (res.status !== 200 || data.error || data.id !== widget.id || !Array.isArray(data.rows))
              failures.push(`${key}: HTTP ${res.status} ${JSON.stringify(data.error)}`);
          }
        }));
      }
      for (const [position, {index, key, analytical}] of reads.entries()) {
        const durations = samples[position]!;
        assert.equal(durations.length, sampleCount);
        const ms = p95(durations);
        measured.set(key, ms);
        if (dashboard.widgets[index]!.kind === 'averageTimeInStatus') statusTimings.push(ms);
        const overBudget = analytical ? ms >= 250 : ms > 300;
        if (overBudget) failures.push(`${mode} run ${run} ${key}: ${ms.toFixed(1)} ms p95`);
      }
    }
    assert.equal(measured.size, 21 * 9 + calendarMonths.length * 9);
    const top = [...measured].sort(([, a], [, b]) => b - a).slice(0, 5);
    t.diagnostic(`${mode} run ${run}: ${measured.size} reads, maximum p95 ${top.map(([key, ms]) => key + '=' + ms.toFixed(1) + ' ms').join(', ')}`);
    const calendars = [...measured].filter(([key]) => key.startsWith('calendar ')).sort(([, a], [, b]) => b - a).slice(0, 5);
    t.diagnostic(`${mode} run ${run}: calendar maximum p95 ${calendars.map(([key, ms]) => key + '=' + ms.toFixed(1) + ' ms').join(', ')}`);
    t.diagnostic(`${mode} run ${run}: averageTimeInStatus maximum p95 ${Math.max(...statusTimings).toFixed(1)} ms (target 220 ms)`);
  }
  assert.deepEqual([...new Set(failures)], []);
});
