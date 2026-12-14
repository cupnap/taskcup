import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {Dashboard, DashboardWidgetData} from '@taskcup/shared';
import {buffers, capture, fullSortUnderLimit, nodes, planRelations, scanned} from './dashboard-calendar-explain';
import {issueFixture, response} from './issues-fixture';
import {seedPool} from './perf-datasets';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type Project = Awaited<ReturnType<Fixture['project']>>;
type Source = ReturnType<typeof calendarSources>[number];
type CalendarRow = {id: string; key: string; day: string};

const zone = 'America/St_Johns';
const dates = ['2009-10', '2009-11', '2010-03', '2010-04'];
const statistics = 'issues,projects,project_members,permission_levels,issue_statuses,query_documents,query_document_issue_rows';
const createdDayIndex = 'dashboard_calendar_project_created_day';

async function seedProjects(f: Fixture) {
  const projects: Project[] = [];
  for (let i = 0; i < 60; i++) projects.push(await f.project('DEP' + String(100 + i)));
  const ids = projects.map(project => project.id);
  const visible = ids.slice(0, 54);
  await f.db.pool.query('UPDATE users SET time_zone=$2 WHERE id=$1', [f.member.id, zone]);
  await f.db.pool.query("INSERT INTO project_members SELECT unnest($1::uuid[]),$2,'member'", [visible, f.member.id]);
  await f.db.pool.query(`INSERT INTO permission_levels(project_id,name,principals)
    SELECT unnest($1::uuid[]),'Сверка под пломбой',ARRAY['role:admin']`, [ids]);
  for (const table of ['issues', 'query_documents', 'query_document_issue_rows'])
    await f.db.pool.query('ALTER TABLE ' + table + ' SET (autovacuum_enabled=false)');
  await f.db.pool.query('ANALYZE ' + statistics);
  const seed = seedPool();
  try {
    for (let start = 1; start <= ids.length; start += 5) await seed.query(`
      INSERT INTO issues(id,project_id,number,type_id,status_id,priority_id,title,author_id,
        created_at,updated_at,security_level_id,archived_at,deleted_at)
      SELECT md5('calendar-review-'||a.idx||'-'||n)::uuid,p.id,n,it.id,st.id,pr.id,
        'Подтверждение маршрута '||p.key||' · накладная '||n,p.lead_id,m.ts,m.ts,
        CASE WHEN n IN (4,20) THEN l.id END, CASE WHEN n IN (5,40) THEN m.ts END, CASE WHEN n IN (6,60) THEN m.ts END
      FROM unnest($1::uuid[]) WITH ORDINALITY a(id,idx)
      JOIN projects p ON p.id=a.id JOIN permission_levels l ON l.project_id=a.id
      JOIN issue_types it ON it.project_id=a.id AND it.position=2
      CROSS JOIN generate_series(1,CASE WHEN a.idx <= 40 THEN 3000 ELSE 4000 END) n
      JOIN issue_statuses st ON st.project_id=a.id AND st.position=1+n%3
      JOIN issue_priorities pr ON pr.position=1+n%5
      CROSS JOIN LATERAL (VALUES (CASE WHEN n <= 8 THEN
          (ARRAY['2009-11-01T02:29:59Z','2009-11-01T02:30:00Z','2009-11-01T02:30:59Z','2009-11-01T02:31:00Z',
                 '2009-11-01T02:31:01Z','2009-11-01T03:29:59Z','2009-11-01T03:30:00Z','2009-12-01T03:30:00Z']::timestamptz[])[n]
        WHEN n BETWEEN 10 AND 13 THEN
          (ARRAY['2010-03-14T03:29:59Z','2010-03-14T03:30:00Z','2010-03-14T03:30:59Z','2010-03-14T03:31:00Z']::timestamptz[])[n-9]
        WHEN n%11=0 AND a.idx<=29 THEN timestamptz '2009-11-01T03:30:00Z'
        WHEN n=9 AND a.idx IN (1,9,23,52) THEN timestamptz '2010-04-30T16:30:00Z'
        ELSE timestamptz '2010-12-16T18:00:00Z'-(n%126)*interval '1 day'+n*interval '1 second' END)) m(ts)
      WHERE a.idx BETWEEN $2 AND $2+4`, [ids, start]);
  } finally {
    await seed.end();
  }
  const {rows: [size]} = await f.db.pool.query<{count: number}>('SELECT count(*)::int AS count FROM issues');
  assert.equal(size?.count, 200_000);
  return {projects, visible};
}

function calendarSources(projects: Project[]) {
  const allKeys = projects.map(project => project.key);
  const filteredKeys = allKeys.slice(7, 39);
  // These ranges were replayed on the previous implementation after ANALYZE. Use that
  // ceiling in both modes and retain the gains measured since.
  return [
    {name: 'all visible', q: '', clause: 'true', keys: [], projectCount: 55, april: 4,
      baseline: [22_541, 14_249, 15_721, 19_895], previous: [13_914, 12_468, 8_011, 509]},
    {name: '54 readable plus 6 hidden', q: 'project IN (' + allKeys.join(',') + ')',
      clause: 'p.key=ANY($4::text[])', keys: allKeys, projectCount: 54, april: 4,
      baseline: [16_852, 12_225, 4_914, 2_112], previous: [13_882, 12_730, 8_273, 689]},
    {name: '32 projects and status', q: 'project IN (' + filteredKeys.join(',') + ') AND statusCategory = todo',
      clause: "p.key=ANY($4::text[]) AND st.category='todo'", keys: filteredKeys, projectCount: 32, april: 2,
      baseline: [7_277, 8_745, 3_328, 1_243], previous: [9_208, 9_746, 6_885, 387]},
  ];
}

async function oracle(f: Fixture, source: Source, month: string, visible: string[]) {
  const {rows} = await f.db.pool.query<CalendarRow>(`SELECT i.id,p.key||'-'||i.number AS key, day.d::text AS day
    FROM issues i JOIN projects p ON p.id=i.project_id JOIN issue_statuses st ON st.id=i.status_id
    CROSS JOIN LATERAL (VALUES ((i.created_at AT TIME ZONE $1)::date)) day(d)
    WHERE p.id=ANY($2::uuid[]) AND i.deleted_at IS NULL AND i.archived_at IS NULL AND i.security_level_id IS NULL
      AND day.d >= $3::date AND day.d < $3::date + interval '1 month' AND (${source.clause})
    ORDER BY day.d,i.number,i.id LIMIT 201`, [zone, visible, month + '-01', ...(source.keys.length ? [source.keys] : [])]);
  return rows;
}

test('Created reconciles dates and tied page boundaries across many TQL projects', async t => {
  const f = await issueFixture(t);
  const {projects, visible} = await seedProjects(f);
  const sources = calendarSources(projects);
  const widgets = sources.map(({q}) => ({id: randomUUID(), column: 0, kind: 'calendar', dateField: 'created',
    source: {kind: 'tql', q}, includeVersions: false}));
  const dashboard = await response<Dashboard>(await f.request(f.member, '/dashboards', 'POST',
    {name: 'Календарь поступлений со складов', widgets}), 201);
  const observe = capture(t);
  for (const mode of ['stale', 'fresh']) await t.test(mode + ' statistics', async t => {
    if (mode === 'fresh') await f.db.pool.query('ANALYZE ' + statistics);
    const failures: string[] = [];
    for (const [index, source] of sources.entries()) for (const [monthIndex, month] of dates.entries()) {
      const label = source.name + ' ' + month;
      const expected = await oracle(f, source, month, visible);
      const url = `/dashboards/${dashboard.id}/widgets/${widgets[index]!.id}?month=${month}`;
      const read = async () => response<DashboardWidgetData>(await f.request(f.member, url), 200);
      const {data, plans} = await observe(read);
      assert.deepEqual(data.rows.map(({id, key, day}) => ({id, key, day})), expected.slice(0, 200), label);
      assert.equal(Boolean(data.truncated), expected.length === 201, label);
      assert.equal(new Set(data.rows.map(row => row.id)).size, data.rows.length, label);

      const operations = plans.flatMap(({plan}) => nodes(plan)).filter(node => node['Actual Loops'] > 0);
      const scans = operations.filter(node => planRelations.has(node['Relation Name'] ?? ''));
      const blocks = plans.reduce((sum, {plan}) => sum + buffers(plan), 0);
      const dateSeekCount = scans.filter(node => node['Index Name'] === createdDayIndex)
        .reduce((sum, node) => sum + node['Actual Loops'], 0);
      t.diagnostic(`${label}: ${blocks} buffers, ${dateSeekCount} date seeks, ${plans.length} statements, ${data.rows.length} rows | ` +
        scans.map(node => `${node['Node Type']} ${node['Index Name'] ?? ''}: ${scanned(node)} rows, ${buffers(node)} buffers`).join(' | '));
      if (plans.length !== 1) failures.push(`${label}: ${plans.length} statements touching calendar data`);
      if (scans.some(node => node['Node Type'] === 'Seq Scan')) failures.push(label + ': sequential scan of calendar data');
      if (dateSeekCount === 0) failures.push(label + ': no creation-day index seek');
      if (operations.some(fullSortUnderLimit)) failures.push(label + ': sorted the full input under LIMIT');
      const baseline = source.baseline[monthIndex]!;
      const reference = Math.min(baseline, source.previous[monthIndex]!);
      const budget = reference + Math.max(50, Math.floor(reference * 0.02));
      if (blocks > budget) failures.push(`${label}: ${blocks} buffers vs ${budget} allowed (previous: ${baseline})`);
      if (month !== '2010-04') continue;

      assert.equal(expected.length, source.april, label);
      assert.deepEqual(await read(), data, label);
      // A seek per project can locate the first occupied range. Subsequent
      // index work must be bounded by the handful of days with physical rows.
      if (dateSeekCount === 0 || dateSeekCount > source.projectCount + 4 * source.april)
        failures.push(`${label}: ${dateSeekCount} date seeks for ${source.april} occupied ranges`);
    }
    assert.deepEqual(failures, []);
  });
});
