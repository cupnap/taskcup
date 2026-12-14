import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { dashboardParallelGadgets, dashboardWidgetSchema, emptyDocument, type Dashboard, type DashboardData, type DashboardFavoriteCount, type DashboardWidgetData } from '@taskcup/shared';
import { maintenanceTransaction } from '../src/core/transaction-settings';
import { seedPerfIssues } from '../src/seed-perf';
import type { TestDataset } from './harness';
import { issueFixture, response } from './issues-fixture';
import { perfProject, perfSources } from './perf-datasets';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';

const projectKey = 'AGING';
const issues = 200_000;
const legacyParallelGadgets = 4;
const sampleCount = 20;
const filterTables = ['query_saved_filters', 'query_filter_preferences'];
const tables = [
  'issues', 'issue_history', 'issue_comments', 'projects', 'users', 'project_members', 'issue_statuses',
  'board_sprint_history', 'release_issue_versions', 'release_version_progress', 'issue_votes', 'issue_watchers',
  'project_components', 'issue_components', 'query_documents', 'query_document_issue_rows', 'worklog_entries', ...filterTables,
];
const source = {kind: 'tql', q: `project = ${projectKey} AND NOT labels = "эксплуатация" ORDER BY created DESC`};
const analyticalBudget = new Set(['averageAge', 'averageTimeInStatus', 'averageTimesInStatus', 'bubble', 'recentlyCreated']);
const legacyOnly = process.env.TQL_PERF_CASES === 'dashboard-legacy';
const countedCap = '1000+';

const dataset: TestDataset = {
  name: 'dashboardreview200k',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    await pool.query('ANALYZE ' + tables.join(','));
    const project = await seedPerfIssues(pool, projectKey, issues, {analyze: false});
    await maintenanceTransaction(pool, async client => {
      await client.query("SET LOCAL statement_timeout='15min'; SET LOCAL enable_seqscan=off");
      const {rows: [responder]} = await client.query<{id: string}>(
        "INSERT INTO users(name,email) VALUES ('Куратор Проверок','route-coordinator@example.test') RETURNING id",
      );
      await client.query(
        `INSERT INTO issue_comments(issue_id,author_id,body,created_at)
         SELECT i.id,$2,'Подтвердили время приёмки.',i.created_at+interval '45 minutes'
         FROM issues i WHERE project_id=$1 AND number%11=0 AND created_at<now()-interval '45 minutes'`,
        [project.id, responder!.id],
      );
      await client.query(
        `INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
         SELECT i.id,i.author_id,'statusId',to_jsonb(s.id),to_jsonb(i.status_id),i.created_at
         FROM issues i JOIN issue_statuses s ON s.project_id=i.project_id AND s.category='in_progress'
         WHERE i.project_id=$1 AND i.resolved_at IS NOT NULL AND i.number%5=0`, [project.id],
      );
      await client.query(
        `UPDATE issues SET title='Проверить пломбы и номера накладных · '||number
         WHERE project_id=$1 AND number%213=0`, [project.id],
      );
      await client.query(
        `UPDATE issues SET labels=array_append(labels,'особый груз'), worklog_original=1800+number%3600,
           worklog_remaining=900+number%1800
         WHERE project_id=$1 AND number%379=0`, [project.id],
      );
    });
  },
};

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type WidgetSettings = {kind: string} & Record<string, unknown>;

const legacyGadgets = [
  {kind: 'distribution', source, field: 'status', chart: 'pie'},
  {kind: 'createdResolved', source, days: 30, interval: 'day'},
  {kind: 'results', source, fields: ['key', 'title', 'status']},
  {kind: 'assigned', source}, {kind: 'activity', source},
  {kind: 'matrix', source, first: 'priority', second: 'status'},
];

async function layout(f: Fixture, name: string, settings: WidgetSettings[]) {
  return response<Dashboard>(await f.request(f.admin, '/dashboards', 'POST', {
    name, columns: 3, share: {kind: 'all'},
    widgets: settings.map((widget, index) => ({...widget, id: randomUUID(), column: index%3})),
  }), 201);
}

async function setupProject(f: Fixture) {
  const project = await perfProject(f.db.pool, projectKey);
  assert.equal(project.lastNumber, issues);
  await f.db.pool.query(
    "INSERT INTO project_members VALUES ($1,$2,'admin'),($1,$3,'member')", [project.id, f.admin.id, f.member.id],
  );
  const {rows: [refs]} = await f.db.pool.query<{board: string; status: string}>(
    `SELECT b.id AS board,s.id AS status FROM boards b JOIN issue_statuses s ON s.project_id=b.project_id
     WHERE b.project_id=$1 AND s.category='in_progress' ORDER BY s.position LIMIT 1`, [project.id],
  );
  const boardId = refs!.board;
  const {rows: [sprint]} = await f.db.pool.query<{id: string}>(
    `INSERT INTO board_sprints(board_id,project_id,name,status,started_at,start_date,end_date)
     VALUES ($1,$2,'Ночные рейсы','active',now()-interval '2 days',current_date-2,current_date+5) RETURNING id`,
    [boardId, project.id],
  );
  const {rows: [version]} = await f.db.pool.query<{id: string}>(
    `INSERT INTO release_versions(project_id,name,start_date,release_date,position)
     VALUES ($1,'Зимний релиз',current_date-5,current_date+3,1) RETURNING id`, [project.id],
  );
  await maintenanceTransaction(f.db.pool, async client => {
    await client.query("SET LOCAL statement_timeout='15min'; SET LOCAL enable_seqscan=off");
    const {rows: components} = await client.query<{id: string}>(
      `INSERT INTO project_components(project_id,name,lead_id)
       VALUES($1,'Контроль склада',$2),($1,'Обработка возврата',$2) RETURNING id`,
      [project.id, project.ownerId],
    );
    await client.query(
      `INSERT INTO issue_components(project_id,issue_id,component_id)
       SELECT project_id,id,CASE WHEN number%23=0 THEN $2::uuid ELSE $3::uuid END
       FROM issues WHERE project_id=$1 AND (number%23=0 OR number%307=0)`,
      [project.id, ...components.map(({id}) => id)],
    );
    await client.query(
      `INSERT INTO board_sprint_history(sprint_id,issue_id,entered_at,start_points)
       SELECT $1,id,now()-interval '3 days',1+number%8 FROM issues WHERE project_id=$2 AND number<=300`,
      [sprint!.id, project.id],
    );
    await client.query(
      `INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
       SELECT project_id,id,'fixVersions',$1 FROM issues WHERE project_id=$2 AND (number<=500 OR number%541=0)`,
      [version!.id, project.id],
    );
    for (const participation of ['issue_votes', 'issue_watchers'])
      await client.query(
        `INSERT INTO ${participation}(issue_id,user_id)
         SELECT id,$2 FROM issues WHERE project_id=$1 AND number%47=1 AND number<=20_000`,
        [project.id, f.member.id],
      );
    await client.query(
      'UPDATE issues SET assignee_id=$2 WHERE project_id=$1 AND status_id=$3 AND number%43=1',
      [project.id, f.member.id, refs!.status],
    );
  });
  return {project, boardId, sprintId: sprint!.id, versionId: version!.id, statusId: refs!.status};
}

async function setupGadgets(f: Fixture, {project, boardId, sprintId, versionId, statusId}: Awaited<ReturnType<typeof setupProject>>) {
  const period = {days: 180, interval: 'week', source};
  const sprintInfo = {boardId, sprintId};
  const dispatch = [
    {kind: 'averageAge', ...period}, {kind: 'averageTimeInStatus', ...period, statusId},
    {kind: 'averageTimesInStatus', ...period, statusId}, {kind: 'bubble', source, days: 90, sizeBy: 'participants'},
    {kind: 'bubble', source, days: 90, sizeBy: 'votes'}, {kind: 'recentlyCreated', ...period}, {kind: 'resolutionTime', ...period},
    {kind: 'timeSince', ...period, dateField: 'due'}, {kind: 'timeSince', ...period, dateField: 'created'},
    {kind: 'timeToFirstResponse', ...period}, {kind: 'labels', source}, {kind: 'heatMap', source, field: 'status'},
    {kind: 'heatMap', source, field: 'assignee'}, {kind: 'workloadPie', source, field: 'assignee', measure: 'original'},
    {kind: 'workloadPie', source, field: 'status', measure: 'remaining'},
    {kind: 'inProgress', source}, {kind: 'voted', source}, {kind: 'watched', source}, {kind: 'calendar', source},
    ...legacyGadgets.slice(0, 5),
  ];
  const release = [
    {kind: 'introduction', text: 'План погрузки и отправления ночных рейсов'},
    {kind: 'quickLinks', links: [{label: 'Список проектов', href: '/projects'}]}, {kind: 'spacer', height: 24},
    {kind: 'daysRemaining', ...sprintInfo}, {kind: 'sprintHealth', ...sprintInfo}, {kind: 'sprintBurndown', ...sprintInfo},
    {kind: 'agileWallboard', ...sprintInfo}, {kind: 'roadMap', projectId: project.id, days: 30},
    {kind: 'versionReport', projectId: project.id, versionId}, {kind: 'projects'},
    {kind: 'favoriteFilters'}, {kind: 'richText', document: emptyDocument()},
    ...legacyGadgets,
    {kind: 'calendar', source, dateField: 'resolved'}, {kind: 'sprintBurndown', ...sprintInfo, unit: 'points'},
    {kind: 'recentlyCreated', ...period}, {kind: 'timeSince', ...period, dateField: 'resolved'},
    {kind: 'heatMap', source, field: 'priority'}, {kind: 'workloadPie', source, field: 'priority', measure: 'spent'},
  ];
  assert.equal(dispatch.length, 24);
  assert.equal(release.length, 24);
  assert.deepEqual(
    new Set([...dispatch, ...release].map(({kind}) => kind)),
    new Set(dashboardWidgetSchema.options.map(schema => schema.shape.kind.value).filter(kind => kind !== 'unavailable')),
  );
  return [
    await layout(f, 'Диспетчерская · 24 гаджета', dispatch),
    await layout(f, 'Выпуски · 24 гаджета', release),
  ];
}

async function openDashboard(f: Fixture, id: string, parallel: number, consume: (gadget: string, kind: string, duration: number) => void) {
  const start = performance.now();
  const url = '/dashboards/' + id;
  const dashboard = await response<Dashboard>(await f.request(f.member, url), 200);
  const queued = dashboard.widgets.entries();
  const failures: string[] = [];
  await Promise.all(Array.from({length: Math.min(parallel, dashboard.widgets.length)}, async () => {
    for (const [index, widget] of queued) {
      const at = performance.now();
      try {
        const data = await response<DashboardWidgetData>(await f.request(f.member, url + '/widgets/' + widget.id), 200);
        assert.equal(data.id, widget.id);
        assert.deepEqual(data.error, undefined);
        if (!['richText', 'spacer'].includes(widget.kind))
          assert.ok(data.rows.length, 'No populated rows');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(widget.kind + ' ' + (performance.now()-at).toFixed(1) + ' ms: ' + message);
      } finally {
        consume(`${widget.kind}#${index + 1}`, widget.kind, performance.now()-at);
      }
    }
  }));
  return {duration: performance.now()-start, failures};
}

function p95(samples: number[]) {
  return [...samples].sort((a, b) => a-b)[Math.ceil(samples.length*0.95)-1]!;
}

const filterPatterns = (weeks: number, offset: number) => {
  const created = `created >= -${weeks}w`;
  const recent = `i.created_at >= now() - interval '${weeks} weeks'`;
  return [
    {tql: `labels = "особый груз" AND ${created} ORDER BY rank`, truth: `i.number%379=0 AND ${recent}`},
    {global: true, tql: `assignee = currentUser() AND ${created} ORDER BY updated DESC`, truth: `i.assignee_id=$2 AND ${recent}`},
    {global: true, tql: `statusCategory != done AND ${created} ORDER BY created DESC`, truth: `s.category<>'done' AND ${recent}`},
    {global: true, tql: `due < now() AND ${created} ORDER BY due DESC`, truth: `i.due_date<=current_date AND ${recent}`},
    offset % 2 === 0
      ? {global: true, tql: `summary ~ "пломбы" AND ${created} ORDER BY updated DESC`, truth: `i.number%213=0 AND ${recent}`}
      : {global: true, tql: `text ~ "маршрута" AND ${created} ORDER BY created`, truth: `i.number%4<>0 AND ${recent}`},
    {tql: `component = "Контроль склада" AND ${created} ORDER BY component`, truth: `i.number%23=0 AND ${recent}`},
    {tql: `component = "Обработка возврата" AND ${created} ORDER BY due`, truth: `i.number%307=0 AND i.number%23<>0 AND ${recent}`},
    {tql: `fixVersion = versionName("Зимний релиз") AND ${created} ORDER BY updated`, truth: `(i.number<=500 OR i.number%541=0) AND ${recent}`},
    {tql: `NOT labels = "эксплуатация" AND ${created} ORDER BY status, created DESC`, truth: `i.number%3<>0 AND ${recent}`},
    {tql: `(due IS EMPTY OR resolved IS NOT EMPTY) AND updated >= -${offset + 3}w ORDER BY priority`,
      truth: `(i.due_date IS NULL OR i.resolved_at IS NOT NULL) AND i.updated_at>=now()-interval '${offset + 3} weeks'`},
  ];
};

async function seedFavorites(f: Fixture, projectId: string, first: number, count: number) {
  const cases = Array.from({length: 5}, (_, group) => filterPatterns(4 + 3*group, group)).flat().slice(first, first + count);
  // Independent truth from fixture attributes. Run it outside the timed HTTP samples.
  const {rows: [expected]} = await f.db.pool.query<{counts: number[]}>(
    `SELECT ARRAY[${cases.map(({truth}) => `count(*) FILTER (WHERE ${truth})::int`).join(',')}] AS counts
     FROM issues i JOIN issue_statuses s ON s.id=i.status_id WHERE i.project_id=$1`, [projectId, f.member.id],
  );
  const counts = new Map<string, number | typeof countedCap>();
  for (const [index, filter] of cases.entries()) {
    const {id} = await response<{id: string}>(await f.request(f.member, '/query/filters', 'POST', {
      name: 'Рейсы · подборка ' + String(first + index).padStart(2, '0'),
      q: filter.global ? filter.tql : `project = ${projectKey} AND ${filter.tql}`, share: {kind: 'private'},
    }), 201);
    await response(await f.request(f.member, '/query/filters/' + id, 'PATCH', {favorite: true}), 200);
    const total = expected!.counts[index]!;
    counts.set(id, total > 1000 ? countedCap : total);
  }
  return counts;
}

async function measureDashboard(
  f: Fixture, dashboard: Dashboard, parallel: number, mode: string, diagnose: (message: string) => void,
  latencyBudget?: number,
) {
  const failures: string[] = [];
  const overBudget: string[] = [];
  for (let run = 1; run <= 3; run++) {
    const timings = new Map<string, {kind: string; samples: number[]}>();
    const completionTimes: number[] = [];
    const consume = (gadget: string, kind: string, ms: number) => {
      const sample = timings.get(gadget) ?? {kind, samples: []};
      sample.samples.push(ms);
      timings.set(gadget, sample);
    };
    for (let n = 0; n < sampleCount; n++) {
      const opened = await openDashboard(f, dashboard.id, parallel, consume);
      completionTimes.push(opened.duration);
      for (const failure of opened.failures) diagnose(failure);
      failures.push(...opened.failures);
    }
    diagnose(`${mode} run ${run} ${dashboard.name} first paint p95: ${p95(completionTimes).toFixed(1)} ms`);
    for (const [gadget, {kind, samples}] of timings) {
      const ms = p95(samples);
      const analytic = analyticalBudget.has(kind);
      const budget = latencyBudget ?? (analytic ? 250 : 300);
      const strictBudget = latencyBudget !== undefined || analytic;
      const exceeded = strictBudget ? ms >= budget : ms > budget;
      const target = kind === 'averageTimeInStatus' ? ', target 220 ms' : '';
      const result = `${mode} run ${run} ${gadget} p95: ${ms.toFixed(1)} ms (budget ${budget} ms${target})${exceeded ? ' over budget' : ''}`;
      diagnose(result);
      if (exceeded) overBudget.push(result);
    }
  }
  assert.deepEqual(failures, []);
  return overBudget;
}

async function growActivity(f: Fixture, projectId: string) {
  await maintenanceTransaction(f.db.pool, async client => {
    await client.query("SET LOCAL statement_timeout='15min'");
    await client.query(
      `INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
       SELECT i.id,i.author_id,change.field,to_jsonb(change.before),to_jsonb(change.after),
              i.created_at+(i.number%12+change.position)*interval '1 hour'
       FROM issues i CROSS JOIN (VALUES
         (1,'title','Согласовать приёмку','Согласовать вечернюю приёмку'),
         (2,'description','Окно разгрузки уточняется','Окно разгрузки с 16:00 до 18:00'),
         (3,'title','Проверить транспорт','Проверить резервный транспорт')
       ) change(position,field,before,after)
       WHERE i.project_id=$1 AND (change.position<>3 OR i.number%2=0)
         AND i.created_at+(i.number%12+change.position)*interval '1 hour' <= now()`, [projectId],
    );
  });
  const {rows: [history]} = await f.db.pool.query<{count: number}>(
    `SELECT count(*)::int FROM issue_history h JOIN issues i ON i.id=h.issue_id WHERE i.project_id=$1`, [projectId],
  );
  assert.ok(history!.count >= 500_000);
}

async function seedWorklogs(f: Fixture, projectId: string) {
  await maintenanceTransaction(f.db.pool, async client => {
    await client.query("SET LOCAL statement_timeout='15min'");
    await client.query(
      `INSERT INTO worklog_entries(issue_id,author_id,project_id,seconds,started_at,comment,restriction)
       SELECT id,$2,project_id,900*(1+number%12),created_at,'Сверка расходных накладных',
         CASE WHEN number%7=0 THEN 'role:admin' WHEN number%5=0 THEN 'role:member' END
       FROM issues WHERE project_id=$1 AND (number%47=0 OR number%101=0)`, [projectId, f.admin.id],
    );
  });
  const {rows: [visible]} = await f.db.pool.query<{total: number; restricted: number}>(
    `SELECT sum(w.seconds) FILTER (WHERE w.restriction IS DISTINCT FROM 'role:admin')::int AS total,
       count(*) FILTER (WHERE w.restriction='role:admin')::int AS restricted
     FROM worklog_entries w JOIN issues i ON i.id=w.issue_id
     WHERE w.project_id=$1 AND NOT 'эксплуатация'=ANY(i.labels)`, [projectId],
  );
  assert.ok(visible!.total > 0 && visible!.restricted > 0);
  return visible!.total;
}

for (const mode of perfStatsModes()) test(`dashboard review · ${mode} statistics · 200,000 issues`, async t => {
  const f = await issueFixture(t, undefined, dataset);
  const setup = await setupProject(f);
  await analyzePerfTables(f.db.pool, mode, tables);
  const legacy = await layout(f, 'Диспетчерская · шесть исходных гаджетов', legacyGadgets);
  // The baseline and this branch use identical widget settings, layout and HTTP requests.
  // The baseline predates the newer gadget kinds.
  await t.test('six legacy gadgets use the same four-request first-render workload on both revisions', async sample => {
    const overBudget = await measureDashboard(f, legacy, legacyParallelGadgets, mode, message => sample.diagnostic(message));
    sample.diagnostic(`${mode} legacy comparator: ${overBudget.length}/${3*legacy.widgets.length} p95 measurements over budget`);
  });
  if (legacyOnly) return;

  const counts = await seedFavorites(f, setup.project.id, 0, 20);
  const visibleSpent = await seedWorklogs(f, setup.project.id);
  await analyzePerfTables(f.db.pool, mode, ['issues', 'worklog_entries']);
  const layouts = await setupGadgets(f, setup);
  await t.test('the compatibility data route returns all widgets on both 24-gadget dashboards without 422', async () => {
    for (const dashboard of layouts) {
      const {widgets} = await response<DashboardData>(await f.request(f.member, '/dashboards/' + dashboard.id + '/data'), 200);
      assert.deepEqual(widgets.map(({id}) => id), dashboard.widgets.map(({id}) => id));
      const kindById = new Map(dashboard.widgets.map(({id, kind}) => [id, kind]));
      assert.deepEqual(widgets.flatMap(({id, error}) => error ? [{kind: kindById.get(id), ...error}] : []), []);
      const spent = dashboard.widgets.find(gadget => gadget.kind === 'workloadPie' && gadget.measure === 'spent');
      if (spent) {
        const rows = widgets.find(({id}) => id === spent.id)!.rows;
        assert.equal(rows.reduce((total, row) => total + Number(row.count), 0), visibleSpent);
      }
    }
  });
  for (const dashboard of layouts) {
    await t.test(`${dashboard.name} first render of every gadget stays within its p95 budget`, async sample => {
      const overBudget = await measureDashboard(f, dashboard, dashboardParallelGadgets, mode, message => sample.diagnostic(message));
      assert.deepEqual(overBudget, []);
    });
  }

  for (const pageSize of [20, 50]) {
    if (counts.size < pageSize)
      for (const [id, expected] of await seedFavorites(f, setup.project.id, counts.size, pageSize - counts.size))
        counts.set(id, expected);
    await analyzePerfTables(f.db.pool, mode, filterTables);
    await t.test(`favorite filters omit counts when disabled for ${pageSize} broad favorites`, async sample => {
      const plain = await layout(f, 'Избранные фильтры', [{kind: 'favoriteFilters', pageSize, showIssueCount: false}]);
      const widget = plain.widgets[0]!;
      const violations: string[] = [];
      for (let run = 1; run <= 3; run++) {
        const durations: number[] = [];
        for (let n = 0; n < sampleCount; n++) {
          const start = performance.now();
          const data = await response<DashboardWidgetData>(
            await f.request(f.member, `/dashboards/${plain.id}/widgets/${widget.id}`), 200,
          );
          durations.push(performance.now()-start);
          assert.equal(data.rows.length, pageSize);
          assert.ok(data.rows.every(row => !('count' in row)));
        }
        const ms = p95(durations);
        const result = `${mode} run ${run} favoriteFilters(${pageSize}, off) p95: ${ms.toFixed(1)} ms`;
        sample.diagnostic(result);
        if (ms > 300) violations.push(result);
      }
      assert.deepEqual(violations, []);
    });

    await t.test(`favorite filters return bounded counts for ${pageSize} diverse TQL queries`, async sample => {
      const counted = await layout(f, 'Избранные фильтры со счётчиками', [{kind: 'favoriteFilters', pageSize}]);
      const url = `/dashboards/${counted.id}/widgets/${counted.widgets[0]!.id}`;
      const violations: string[] = [];
      for (let run = 1; run <= 3; run++) {
        const listDurations: number[] = [];
        const completionTimes: number[] = [];
        const timings = new Map<string, number[]>();
        let numCounted = 0;
        let capped = 0;
        for (let n = 0; n < sampleCount; n++) {
          const start = performance.now();
          const data = await response<DashboardWidgetData>(await f.request(f.member, url), 200);
          listDurations.push(performance.now()-start);
          assert.deepEqual(data.rows.map(row => row.id), [...counts.keys()]);
          assert.ok(data.rows.every(row => row.count === null), 'Counts are enabled and queued for each filter by default');
          const pending = data.rows.values();
          await Promise.all(Array.from({length: dashboardParallelGadgets}, async () => {
            for (const row of pending) {
              const id = String(row.id);
              const at = performance.now();
              const res = await f.request(f.member, url + '/filters/' + id + '/count');
              const payload = await res.json() as DashboardFavoriteCount;
              const times = timings.get(id) ?? [];
              times.push(performance.now()-at);
              timings.set(id, times);
              const expected = counts.get(id);
              if (res.status !== 200 || payload.count !== expected) {
                violations.push(`${row.name} status=${res.status} count=${payload.count} expected=${expected}`);
                continue;
              }
              numCounted++;
              if (payload.count === countedCap) capped++;
            }
          }));
          completionTimes.push(performance.now()-start);
        }
        const listMs = p95(listDurations);
        const maxCountMs = Math.max(...[...timings.values()].map(p95));
        const result = `${mode} run ${run} favoriteFilters(${pageSize}, on) p95: list=${listMs.toFixed(1)} ms, slowest filter=${maxCountMs.toFixed(1)} ms, completed=${p95(completionTimes).toFixed(1)} ms; ${numCounted}/${pageSize*sampleCount} counts (${capped} capped)`;
        sample.diagnostic(result);
        if (Math.max(listMs, maxCountMs) > 300 || numCounted !== pageSize*sampleCount) violations.push(result);
        if (capped === 0 || capped === numCounted) violations.push('Both exact and capped counts must complete');
      }
      assert.deepEqual([...new Set(violations)], []);
    });
  }

  await t.test('activity first page meets its p95 budget with at least 500,000 historical changes', async sample => {
    await growActivity(f, setup.project.id);
    await analyzePerfTables(f.db.pool, mode, ['issue_history']);
    const journal = await layout(f, 'Журнал диспетчерской · 500 тыс. изменений', [{kind: 'activity', source}]);
    const overBudget = await measureDashboard(f, journal, dashboardParallelGadgets, mode, message => sample.diagnostic(message));
    assert.deepEqual(overBudget, []);
  });
  await t.test('activity pages past 9,000 restricted changes within 100 ms p95', async sample => {
    const inserted = await f.db.pool.query(`
      INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at,worklog_restriction)
      SELECT id,$2,CASE WHEN n%10=0 THEN 'title' ELSE 'worklog' END,'null'::jsonb,
        to_jsonb('Сверка итогов смены №' || n),now()-n*interval '1 millisecond',
        CASE WHEN n%10<>0 THEN 'role:admin' END
      FROM (SELECT id,row_number() OVER (ORDER BY number) AS n FROM issues
        WHERE project_id=$1 AND labels @> ARRAY['доставка'] ORDER BY number LIMIT 10000) recent`,
    [setup.project.id, f.admin.id]);
    assert.equal(inserted.rowCount, 10_000);
    await analyzePerfTables(f.db.pool, mode, ['issue_history']);
    const journal = await layout(f, 'Журнал диспетчерской · закрытые записи', [{kind: 'activity', source}]);
    const url = '/dashboards/' + journal.id + '/widgets/' + journal.widgets[0]!.id;
    const data = await response<DashboardWidgetData>(await f.request(f.member, url), 200);
    assert.equal(data.rows.length, 20);
    assert.ok(data.rows.every(row => row.field === 'title'));
    const overBudget = await measureDashboard(f, journal, dashboardParallelGadgets, mode, message => sample.diagnostic(message), 100);
    assert.deepEqual(overBudget, []);
  });
});
