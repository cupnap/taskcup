import type { CalendarReport, ReportQuery } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { ApiError } from '../../core';
import type { ReportRows } from './scope';

type CalendarQuery = Extract<ReportQuery, {kind: CalendarReport['kind']}>;
const dateColumns = {created: 'created_at', updated: 'updated_at', resolved: 'resolved_at', due: 'due_date'} as const;

type CustomDate = {id: string; kind: 'date' | 'datetime'};

export async function calendarCustomDate(client: PoolClient, id: string): Promise<CustomDate> {
  const {rows: [field]} = await client.query<CustomDate>(
    "SELECT id,kind FROM customfield_definitions WHERE id=$1 AND kind IN ('date','datetime')", [id],
  );
  if (!field) throw new ApiError(404, 'NOT_FOUND', 'Date field not found');
  return field;
}

function observations(query: CalendarQuery, zone: string, custom?: CustomDate & {parameter: string}) {
  const day = (column: string) => `(${column} AT TIME ZONE ${zone})::date`;
  switch (query.kind) {
    case 'createdResolved':
      return `SELECT event.day,event.created,event.resolved,0 AS count,NULL::float8 AS duration
        FROM ${query.unresolved === 'true' ? 'packed' : `(
          SELECT ${day('created_at')} AS opened,${day('resolved_at')} AS closed,count(*)::int AS size
          FROM matched
          WHERE (created_at>=b.first_at AND created_at<b.after_at)
             OR (resolved_at>=b.first_at AND resolved_at<b.after_at)
          GROUP BY 1,2
        ) packed`}
        CROSS JOIN LATERAL (VALUES (opened,size,0),(closed,0,size)) event(day,created,resolved)
        WHERE event.day>=b.first_day AND event.day<b.after_day`;
    case 'recentlyCreated':
      return `SELECT ${day('created_at')} AS day, 1 AS created, (resolved_at IS NOT NULL)::int AS resolved,
        0 AS count, NULL::float8 AS duration FROM matched
        WHERE created_at>=b.first_at AND created_at<b.after_at`;
    case 'resolutionTime':
      return `SELECT ${day('resolved_at')} AS day, 0 AS created, 0 AS resolved, 1 AS count,
        extract(epoch FROM resolved_at-created_at)::float8/86400 AS duration FROM matched
        WHERE resolved_at>=b.first_at AND resolved_at<b.after_at AND resolved_at>=created_at`;
    case 'timeSince': {
      const dated = query.dateField === 'due' || custom?.kind === 'date';
      const column = custom ? dated ? 'v.date_value' : 'v.time_value'
        : dateColumns[query.dateField as keyof typeof dateColumns];
      const fieldScope = custom ? `JOIN customfield_values v ON v.issue_id=matched.id AND v.field_id=${custom.parameter}
        WHERE matched.type_id IN (SELECT t.id FROM issue_types t JOIN customfield_definitions d ON d.id=${custom.parameter}
          AND customfield_visible(d,t.project_id,t.id)) AND` : 'WHERE';
      return `SELECT ${dated ? column : day(column)} AS day, 0 AS created, 0 AS resolved, 1 AS count,
        NULL::float8 AS duration FROM matched ${fieldScope}
        ${column}>=${dated ? 'b.first_day' : 'b.first_at'} AND ${column}<${dated ? 'b.after_day' : 'b.after_at'}`;
    }
    case 'averageAge':
      throw new Error('Average age uses historical resolution intervals');
  }
}

function openIssueHistory(zone: string, period: string, includeRecordedDates: boolean) {
  // Current dates define an uninterrupted interval of open time. For each
  // reopening, the former resolution date tells us which closed interval to subtract.
  const resolved = `(resolved_at AT TIME ZONE ${zone})::date`;
  const visibleClosure = 'resolved_at BETWEEN created_at AND transaction_timestamp()';
  const dates = includeRecordedDates
    ? `${resolved} AS closed, created_at<=transaction_timestamp() AS has_opened, ${visibleClosure} AS has_closed`
    : `CASE WHEN ${visibleClosure} THEN ${resolved} END AS closed`;
  // The trend and the daily creation and resolution counts share one authorization scan.
  const opened = includeRecordedDates ? 'CASE WHEN has_opened THEN opened END' : 'opened';
  const closed = includeRecordedDates ? 'CASE WHEN has_closed THEN closed END' : 'closed';
  const weight = includeRecordedDates ? '0::float8' : 'sum(extract(epoch FROM created_at)::float8)';
  const reopenedWeight = includeRecordedDates ? '0::float8' : 'event.delta*extract(epoch FROM m.created_at)::float8';
  return `, packed AS (
    SELECT (created_at AT TIME ZONE ${zone})::date AS opened,${dates},
      count(*)::int AS size,${weight} AS weight
    FROM matched ${includeRecordedDates ? '' : 'WHERE created_at<=transaction_timestamp()'}
    GROUP BY ${includeRecordedDates ? '1,2,3,4' : '1,2'}
  ), events AS (
    SELECT event.day,event.delta,event.weight FROM packed
    CROSS JOIN LATERAL (VALUES (${opened},size,weight),(${closed},-size,-weight)) event(day,delta,weight)
    UNION ALL
    SELECT (event.moment AT TIME ZONE ${zone})::date,event.delta,${reopenedWeight}
    FROM issue_history h JOIN matched m ON m.id=h.issue_id
    CROSS JOIN LATERAL (
      SELECT CASE WHEN pg_input_is_valid(h.old_value #>> '{}','timestamp with time zone')
        THEN (h.old_value #>> '{}')::timestamptz END AS closed_at
    ) prior
    CROSS JOIN LATERAL (VALUES (prior.closed_at,-1),(h.created_at,1)) event(moment,delta)
    WHERE h.field='resolvedAt' AND (h.new_value IS NULL OR h.new_value='null'::jsonb)
      AND prior.closed_at>=m.created_at AND prior.closed_at<h.created_at
      AND (m.resolved_at IS NULL OR h.created_at<=m.resolved_at)
      AND event.moment<=transaction_timestamp()
  ), deltas AS (
    SELECT date_trunc(${period}, greatest(b.first_day,e.day)::timestamp)::date AS bucket,
      sum(delta) AS count_delta, sum(weight) AS time_delta
    FROM events e CROSS JOIN bounds b
    WHERE e.day<b.after_day
    GROUP BY 1
  ), running AS (
    SELECT p.*, coalesce(sum(d.count_delta) OVER w,0)::int AS count, sum(d.time_delta) OVER w AS creation_sum
    FROM periods p LEFT JOIN deltas d USING (bucket)
    WINDOW w AS (ORDER BY p.bucket ROWS UNBOUNDED PRECEDING)
  )`;
}

const ageProjection = `SELECT day::text, 0 AS created, 0 AS resolved,
    CASE WHEN start_at<=transaction_timestamp() THEN count ELSE 0 END AS count,
    CASE WHEN count>0 AND start_at<=transaction_timestamp()
      THEN (extract(epoch FROM least(end_at,transaction_timestamp()))::float8-creation_sum/count)::float8/86400 END AS "averageDays"
  FROM running ORDER BY bucket`;

export async function readCalendar(client: PoolClient, query: CalendarQuery, zone: string, rows: ReportRows, customDate?: CustomDate): Promise<CalendarReport> {
  const values: unknown[] = [];
  const bind = (value: unknown) => '$' + values.push(value);
  const source = rows(bind);
  const timezone = bind(zone);
  const from = bind(query.from);
  const to = bind(query.to);
  const period = bind(query.interval);
  const interval = query.interval === 'quarter' ? '3 months' : '1 ' + query.interval;
  const step = bind(interval);
  const age = query.kind === 'averageAge';
  const trend = query.kind === 'createdResolved' && query.unresolved === 'true';
  const custom = customDate && {...customDate, parameter: bind(customDate.id)};
  const ctes = `WITH bounds AS (
    SELECT ${from}::date AS first_day,${to}::date+1 AS after_day,
      ${from}::date::timestamp AT TIME ZONE ${timezone} AS first_at,
      (${to}::date+1)::timestamp AT TIME ZONE ${timezone} AS after_at
  ), periods AS (
    SELECT d::date AS bucket,greatest(d::date,b.first_day) AS day,
      greatest(d::date,b.first_day)::timestamp AT TIME ZONE ${timezone} AS start_at,
      least((d+${step}::interval)::date,b.after_day)::timestamp AT TIME ZONE ${timezone} AS end_at
    FROM bounds b CROSS JOIN LATERAL generate_series(date_trunc(${period},b.first_day::timestamp),
      date_trunc(${period},(b.after_day-1)::timestamp),${step}::interval) d
  ), matched AS NOT MATERIALIZED (
    SELECT ${age ? 'id,created_at,resolved_at' : 'id,type_id,created_at,updated_at,resolved_at,due_date'} FROM (${source}) i
    ${age ? 'WHERE created_at<(SELECT after_at FROM bounds)' : ''}
  )`;
  const observedBucket = `CASE WHEN ${period}='day' THEN e.day ELSE date_trunc(${period},e.day::timestamp)::date END`;
  const history = age || trend ? openIssueHistory(timezone, period, trend) : '';
  const select = age ? ageProjection : `, totals AS (
    SELECT ${observedBucket} AS bucket,sum(created) AS created,sum(resolved) AS resolved,
      sum(count)::int AS count,avg(duration) AS average
    FROM bounds b CROSS JOIN LATERAL (${observations(query, timezone, custom)}) e GROUP BY 1
  )
  SELECT p.day::text,${query.kind === 'createdResolved' && query.cumulative === 'true'
    ? '(sum(coalesce(t.created,0)) OVER w)::int AS created,(sum(coalesce(t.resolved,0)) OVER w)::int AS resolved'
    : 'coalesce(t.created,0)::int AS created,coalesce(t.resolved,0)::int AS resolved'},
    coalesce(t.count,0) AS count,t.average AS "averageDays"${trend
      ? ',CASE WHEN p.start_at<=transaction_timestamp() THEN r.count END AS unresolved' : ''}
  FROM periods p LEFT JOIN totals t USING (bucket)
  ${trend ? 'JOIN running r USING (bucket)' : ''}
  WINDOW w AS (ORDER BY p.bucket ROWS UNBOUNDED PRECEDING)
  ORDER BY p.bucket`;
  if (age || trend) await client.query("SET LOCAL work_mem='16MB'");
  const {rows: points} = await client.query<CalendarReport['points'][number]>(ctes + history + ' ' + select, values);
  return {kind: query.kind, interval: query.interval, points};
}

export async function readReleaseMarkers(client: PoolClient, query: Extract<CalendarQuery, {kind: 'createdResolved'}>,
  homeProject: string, matched: ReportRows | undefined, readable: {sql: string; values: readonly unknown[]},
) {
  const values: unknown[] = [...readable.values];
  const bind = (value: unknown) => '$' + values.push(value);
  const home = bind(homeProject);
  const period = `v.release_date BETWEEN ${bind(query.from)}::date AND ${bind(query.to)}::date`;
  const scope = matched
    ? `(v.project_id=${home} OR v.project_id IN (SELECT project_id FROM (${matched(bind)}) matches))`
    : `v.project_id=${home}`;
  const {rows} = await client.query<NonNullable<CalendarReport['releaseMarkers']>[number]>(`
    SELECT v.id,v.name,v.release_date::text AS day
    FROM release_versions v
    WHERE v.released AND NOT v.archived AND ${period} AND ${scope}
      AND v.project_id IN (SELECT id FROM (${readable.sql}) readable)
      ${query.versions === 'major' ? "AND v.name ~ '^[0-9]+[.][0-9]+$'" : ''}
    ORDER BY v.release_date,v.name,v.id`, values);
  return rows;
}
