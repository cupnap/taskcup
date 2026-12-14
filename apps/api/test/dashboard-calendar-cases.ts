import {randomUUID} from 'node:crypto';
import type {Dashboard, DashboardWidgetData} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import {issueFixture, response} from './issues-fixture';
import {seedPool} from './perf-datasets';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type DashboardField = {id: string; kind: 'date' | 'datetime'};
type DateName = 'due' | 'created' | 'updated' | 'resolved' | 'date' | 'datetime';
type SourceName = 'small' | 'saved-small' | 'tql-label' | 'instance' | 'tql-two-projects' | 'tql-big' | 'tql-fts'
  | 'tql-status' | 'tql-done' | 'project-or-label' | 'big-and-label' | 'tql-keys'
  | 'project-uuid-or-label' | 'small-and-common-label';
type WindowName = 'peak' | 'empty' | 'source-empty' | 'default' | 'local-boundary' | 'import-day';
export type CalendarCase = {
  sourceName: SourceName;
  dateName: DateName;
  windowName: WindowName;
  from: string;
  month: string;
  predicate: string;
  moment: string;
  fieldId: string | null;
  sourceRows?: number;
  url: string;
};

const zone = 'America/Los_Angeles';
const fixtureClock = '2026-12-04T18:01:00Z';
const textCutoff = '2026-10-10T00:00:00Z';
export const calendarFixtureMonth = '2026-12-01';
const months = (start: string, offset: number) => {
  const date = new Date(start + 'T00:00:00Z');
  date.setUTCMonth(date.getUTCMonth() + offset);
  return date.toISOString().slice(0, 10);
};

const asLocalDay = (column: string) => `(${column} AT TIME ZONE $4)::date`;
const dates = {
  due: 'i.due_date',
  created: asLocalDay('i.created_at'),
  updated: asLocalDay('i.updated_at'),
  resolved: asLocalDay('i.resolved_at'),
  date: 'v.date_value',
  datetime: asLocalDay('v.time_value'),
} satisfies Record<DateName, string>;

async function calendarSeed(f: Fixture, batchImport: boolean) {
  const seed = seedPool();
  const projects = [f.main.id];
  const {rows: fields} = await f.db.pool.query<DashboardField>(`INSERT INTO customfield_definitions(name,kind)
    VALUES ('Плановая дата выдачи','date'),('Проверено на складе','datetime') RETURNING id,kind`);
  try {
    for (const [key, count, offset] of [
      ['BIG', 150_000, 0],
      ['OLDA', 15_000, -8],
      ['OLDB', 15_000, -4],
      ['NEXT', 19_100, 4],
      ['SMALL', 600, 3],
      ['CLOSED', 300, 3],
    ] as const) {
      const today = months(calendarFixtureMonth, offset).slice(0, 8) + '15';
      const project = await seedPerfIssues(seed, key, count, {
        analyze: false, fixtureClock: batchImport ? today + 'T18:01:00Z' : fixtureClock, today,
        duePeakMonth: key === 'BIG' ? months(calendarFixtureMonth, 3).slice(0, 7) : undefined,
      });
      if (key === 'CLOSED') continue;
      projects.push(project.id);
      await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member')", [project.id, f.member.id]);
      await f.db.pool.query(`INSERT INTO permission_levels(project_id,name,principals)
        VALUES ($1,'Начальник смены',ARRAY['role:admin'])`, [project.id]);
    }
    if (batchImport) {
      const imported = await seed.query(`UPDATE issues i SET created_at=($1::date + time '00:01') AT TIME ZONE $2
        FROM projects p WHERE p.key='BIG' AND i.project_id=p.id AND i.number%10=0`,
      [months(calendarFixtureMonth, -1), zone]);
      if (imported.rowCount !== 15_000) throw Error('Expected 15,000 imported issues sharing one timestamp');
    }
    await seed.query(`UPDATE issues i SET security_level_id=l.id
      FROM permission_levels l WHERE i.project_id=l.project_id AND i.number=1`);
    await seed.query('UPDATE issues SET archived_at=$1 WHERE number=2', [fixtureClock]);
    await seed.query('UPDATE issues SET deleted_at=$1 WHERE number=3', [fixtureClock]);
    await seed.query("UPDATE issues SET labels=labels||ARRAY['аудит поставок'] WHERE number%331=4");
    await seed.query(`INSERT INTO customfield_values(issue_id,field_id,value,date_value,time_value)
      SELECT i.id,field.id,CASE WHEN field.kind='date' THEN to_jsonb(i.due_date)
        ELSE to_jsonb(i.due_date::timestamp AT TIME ZONE $2) END,
        CASE WHEN field.kind='date' THEN i.due_date END,
        CASE WHEN field.kind='datetime' THEN i.due_date::timestamp AT TIME ZONE $2 END
      FROM issues i CROSS JOIN customfield_definitions field
      WHERE field.id=ANY($1::uuid[]) AND i.due_date IS NOT NULL AND i.number%2=0`, [fields.map(field => field.id), zone]);
  } finally {
    await seed.end();
  }
  await f.db.pool.query(`UPDATE issues i SET updated_at=v.ts, due_date=(v.ts AT TIME ZONE $2)::date,
    resolved_at=CASE WHEN i.resolved_at IS NOT NULL THEN v.ts ELSE NULL END
    FROM projects p CROSS JOIN (VALUES (7,$1::date - interval '1 second'),(8,$1::date::timestamp),
      (10,$1::date + interval '1 month' - interval '1 second'),(11,$1::date + interval '1 month')) x(n,dt)
    CROSS JOIN LATERAL (SELECT x.dt AT TIME ZONE $2 AS ts) v WHERE p.key='SMALL' AND i.project_id=p.id AND i.number=x.n`,
  [calendarFixtureMonth, zone]);
  await f.db.pool.query(`UPDATE customfield_values v SET time_value=($1::date::timestamp AT TIME ZONE $2),
    value=to_jsonb($1::date::timestamp AT TIME ZONE $2) FROM issues i JOIN projects p ON p.id=i.project_id
    WHERE v.issue_id=i.id AND v.time_value IS NOT NULL AND p.key='SMALL' AND i.number=8`, [calendarFixtureMonth, zone]);
  return {fields, projects};
}

type Source = {
  name: SourceName;
  source: {kind: 'tql'; q: string} | {kind: 'filter'; id: string};
  predicate: string;
  sourceRows?: number;
  dateNames?: DateName[];
};
const tql = (q: string) => ({kind: 'tql' as const, q});

async function calendarSources(f: Fixture): Promise<Source[]> {
  const saved = await response<{id: string}>(await f.request(f.member, '/query/filters', 'POST', {
    name: 'Открытые задачи малого склада', q: 'project = SMALL AND statusCategory != done',
  }), 201);
  return [
    {name: 'small', source: tql('project = SMALL ORDER BY rank'), predicate: "p.key='SMALL'", sourceRows: 600},
    {name: 'saved-small', source: {kind: 'filter', id: saved.id}, predicate: "p.key='SMALL' AND s.category<>'done'",
      sourceRows: 600, dateNames: ['due', 'updated', 'date']},
    {name: 'tql-label', source: tql('labels = "аудит поставок"'), predicate: "i.labels @> ARRAY['аудит поставок']", sourceRows: 610},
    {name: 'instance', source: tql(''), predicate: 'true'},
    {name: 'tql-two-projects', source: tql('project in (SMALL, SHIP)'), predicate: "p.key IN ('SMALL','SHIP')", sourceRows: 600},
    {name: 'tql-big', source: tql('project = BIG AND statusCategory = in_progress'),
      predicate: "p.key='BIG' AND s.category='in_progress'"},
    {name: 'tql-fts', source: tql(`text ~ "накладную" AND created >= "${textCutoff}" ORDER BY created DESC`),
      predicate: `position('накладную' in i.description)>0 AND i.created_at >= '${textCutoff}'::timestamptz`, dateNames: ['due', 'created']},
    {name: 'tql-status', source: tql('statusCategory = in_progress ORDER BY created'),
      predicate: "s.category='in_progress'", dateNames: ['due']},
    {name: 'tql-done', source: tql('statusCategory = done'), predicate: "s.category='done'", dateNames: ['resolved']},
    {name: 'project-or-label', source: tql('project = SMALL OR labels = "несуществующий маршрут"'),
      predicate: "p.key='SMALL' OR i.labels @> ARRAY['несуществующий маршрут']", sourceRows: 600},
    {name: 'big-and-label', source: tql('project = BIG AND labels = "аудит поставок"'),
      predicate: "p.key='BIG' AND i.labels @> ARRAY['аудит поставок']", sourceRows: 610},
    {name: 'tql-keys', source: tql('key IN (SMALL-12, SMALL-14)'),
      predicate: "p.key='SMALL' AND i.number IN (12,14)", sourceRows: 2},
    {name: 'project-uuid-or-label', source: tql(`project = ${f.main.id} OR labels = "аудит поставок"`),
      predicate: "p.key='SHIP' OR i.labels @> ARRAY['аудит поставок']", sourceRows: 610, dateNames: ['due']},
    {name: 'small-and-common-label', source: tql('project = SMALL AND labels = "доставка"'),
      predicate: "p.key='SMALL' AND i.labels @> ARRAY['доставка']", sourceRows: 600, dateNames: ['due']},
  ];
}

function calendarWindows(current: string, sourceName: SourceName, dateName: DateName) {
  const peak = dateName === 'created' || dateName === 'updated' || dateName === 'resolved' ? -1 : 3;
  const windows: {windowName: WindowName; from: string}[] = [
    {windowName: 'peak', from: months(current, peak)},
    {windowName: 'empty', from: months(current, 9)},
    {windowName: 'default', from: current},
  ];
  if (sourceName === 'tql-big' && (dateName === 'date' || dateName === 'datetime'))
    windows.push({windowName: 'source-empty', from: months(current, 5)});
  if (sourceName === 'tql-keys' && (dateName === 'date' || dateName === 'datetime'))
    windows.push({windowName: 'source-empty', from: months(current, 1)});
  if (sourceName === 'small') windows.push({windowName: 'local-boundary', from: current});
  return windows;
}

export async function calendarCases(f: Fixture, batchImport = false) {
  await f.db.pool.query('UPDATE users SET time_zone=$2 WHERE id=$1', [f.member.id, zone]);
  const {fields, projects} = await calendarSeed(f, batchImport);
  const sources = (await calendarSources(f)).filter(source =>
    !batchImport || source.name === 'instance' || source.name === 'tql-big');
  const dateNames = batchImport ? ['created'] as const : Object.keys(dates) as DateName[];
  const matrix = sources.flatMap(source => (source.dateNames ?? dateNames).map(dateName => {
    const field = fields.find(f => f.kind === dateName);
    const widget = {
      id: randomUUID(), column: 0, kind: 'calendar', source: source.source,
      dateField: field ? 'cf[' + field.id + ']' : dateName, includeVersions: false,
    };
    return {source, dateName, field, widget};
  }));
  const cases: CalendarCase[] = [];
  for (let offset = 0; offset < matrix.length; offset += 20) {
    const slice = matrix.slice(offset, offset + 20);
    const dashboard = await response<Dashboard>(await f.request(f.member, '/dashboards', 'POST', {
      name: 'Календарь склада ' + offset, widgets: slice.map(row => row.widget),
    }), 201);
    for (const {source, dateName, field, widget} of slice) {
      const url = '/dashboards/' + dashboard.id + '/widgets/' + widget.id;
      const windows = batchImport ? [{windowName: 'import-day' as const, from: months(calendarFixtureMonth, -1)}]
        : calendarWindows(calendarFixtureMonth, source.name, dateName);
      for (const {windowName, from} of windows) {
        const month = windowName === 'default' ? '' : from.slice(0, 7);
        cases.push({sourceName: source.name, dateName, windowName, from, month, predicate: source.predicate,
          moment: dates[dateName], fieldId: field?.id ?? null, sourceRows: source.sourceRows, url});
      }
    }
  }
  await response(await f.request(f.member, cases[0]!.url + '?month=0000-00'), 400);
  return {cases, projects};
}

export async function calendarOracle(f: Fixture, entry: CalendarCase, projects: string[]) {
  const {rows} = await f.db.pool.query<{id: string; key: string; day: string; position: number}>(`
    WITH input AS (SELECT $1::date AS month,$2::boolean AS three,$3::uuid[] AS projects,$4::text AS zone),
      matches AS (
        SELECT i.id,p.key||'-'||i.number AS key,i.number,${entry.moment} AS day
        FROM issues i JOIN projects p ON p.id=i.project_id JOIN issue_statuses s ON s.id=i.status_id
        ${entry.fieldId ? 'JOIN customfield_values v ON v.issue_id=i.id AND v.field_id=$5::uuid' : ''}
        CROSS JOIN input c
        WHERE i.project_id=ANY(c.projects) AND i.deleted_at IS NULL AND i.archived_at IS NULL
          AND i.security_level_id IS NULL AND (${entry.predicate})
      ), ranked AS (
        SELECT m.*,row_number() OVER(PARTITION BY date_trunc('month',day) ORDER BY day,number,id)::int AS position
        FROM matches m CROSS JOIN input c
        WHERE day>=CASE WHEN c.three THEN (c.month-interval '1 month')::date ELSE c.month END
          AND day<(c.month+CASE WHEN c.three THEN interval '2 months' ELSE interval '1 month' END)::date
      )
      SELECT id,key,day::text,position FROM ranked WHERE position<=201 ORDER BY day,number,id`,
  [entry.from, !entry.month, projects, zone, ...(entry.fieldId ? [entry.fieldId] : [])]);
  return {
    rows: rows.filter(row => row.position <= 200).map(({id, key, day}) => ({id, key, day})),
    truncated: rows.some(row => row.position === 201),
  };
}

export function readCalendarCase(f: Fixture, entry: CalendarCase) {
  return f.request(f.member, entry.url + (entry.month ? '?month=' + entry.month : '')).then(res => response<DashboardWidgetData>(res, 200));
}
