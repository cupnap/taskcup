import type { Actor, BoardCalendar, ControlReport, FlowReport } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import type { AccessService } from '../../core';
import { visibleIssues } from '../issues';
import { reportProjectPredicate } from './sprints';
import { addRevision, valueAt, type StatusCategories, type Timeline } from './history';

type Boundary = {day: string; start: number; end: number; workday: boolean};
type BoardRevision = {
  at: number;
  columns: {id: string; name: string; statusIds: string[]}[];
};

export async function reportDays(client: PoolClient, zone: string, from: string, to: string, calendar?: BoardCalendar | null) {
  const {rows} = await client.query<Boundary>(
    `SELECT d::date::text AS day,
      extract(epoch FROM (d AT TIME ZONE $3))::float8*1000 AS start,
      extract(epoch FROM ((d+interval '1 day') AT TIME ZONE $3))::float8*1000 AS "end",
      extract(isodow FROM d)::int=ANY($4::int[]) AND d::date<>ALL($5::date[]) AS workday
      FROM generate_series($1::date::timestamp,$2::date::timestamp,interval '1 day') d`,
    [from,to,zone,calendar?.weekdays ?? [1,2,3,4,5,6,7],calendar?.holidays ?? []],
  );
  return rows;
}

function columnTimeline(revisions: readonly BoardRevision[]) {
  const columns = new Map<string, {id: string; name: string}>();
  for (const revision of [...revisions].reverse()) {
    for (const {id,name} of revision.columns) if (!columns.has(id)) columns.set(id, {id,name});
  }
  const columnIds = new Map([...columns.keys()].map((id,index) => [id,index]));
  const timeline: Timeline<number | null> = new Map();
  let previous = new Map<string, number>();
  for (const revision of revisions) {
    const current = new Map(revision.columns.flatMap(({id,statusIds}) => statusIds.map(status => [status,columnIds.get(id)!] as const)));
    for (const status of new Set([...previous.keys(), ...current.keys()])) {
      addRevision(timeline,status,{at: revision.at, value: current.get(status) ?? null});
    }
    previous = current;
  }
  return { columns: [...columns.values()], timeline };
}

export async function readFlow(
  client: PoolClient, access: AccessService, actor: Actor, boardId: string, project: string | null, days: Boundary[], zone: string, bindRows?: (bind: (value: unknown) => string) => string,
): Promise<FlowReport> {
  const end = days.at(-1)!.end;
  const {rows} = await client.query<BoardRevision>(
    `SELECT floor(extract(epoch FROM at)*1000)::float8 AS at,columns
      FROM report_board_revisions WHERE board_id=$1 AND at<to_timestamp($2) ORDER BY at,revision`,
    [boardId,end/1000],
  );
  const {columns,timeline} = columnTimeline(rows);
  const scope = visibleIssues(access, actor);
  const values: unknown[] = bindRows ? [] : [...scope.values];
  const bind = (value: unknown) => '$' + values.push(value);
  const visible = bindRows ? bindRows(bind) : scope.sql;
  const projectFilter = reportProjectPredicate(access, actor, project, bind, 'project_id');
  const from = '$' + values.push(days[0]!.day);
  const to = '$' + values.push(end / 1000);
  const timeZone = bind(zone);
  // Replay at daily boundaries in PostgreSQL so only status/day deltas cross the wire.
  const {rows:deltas} = await client.query<{day:string;status:string;delta:number}>(
    `WITH visible AS NOT MATERIALIZED (${visible}),
    project_issues AS MATERIALIZED (
      SELECT id,created_at,status_id FROM visible
      WHERE ${projectFilter} AND created_at<to_timestamp(${to})
    ), transitions AS MATERIALIZED (
      SELECT h.issue_id,h.created_at AS at,i.created_at AS created,
        row_number() OVER history AS sequence,
        coalesce(lag(h.new_value #>> '{}') OVER history,h.old_value #>> '{}', i.status_id::text) AS before,
        h.new_value #>> '{}' AS after
      FROM issue_history h JOIN project_issues i ON i.id=h.issue_id
      WHERE h.field='statusId' AND jsonb_typeof(h.new_value)='string'
      WINDOW history AS (PARTITION BY h.issue_id ORDER BY h.created_at,h.id)
    ), deltas AS (
      SELECT greatest(${from}::date,(i.created_at AT TIME ZONE ${timeZone})::date) AS day,coalesce(t.before,i.status_id::text) AS status,1 AS delta
      FROM project_issues i LEFT JOIN transitions t ON t.issue_id=i.id AND t.sequence=1
      UNION ALL
      SELECT greatest(${from}::date,(t.created AT TIME ZONE ${timeZone})::date,(t.at AT TIME ZONE ${timeZone})::date),v.status,v.delta
      FROM transitions t CROSS JOIN LATERAL (VALUES (t.before,-1),(t.after,1)) v(status,delta)
      WHERE t.at < to_timestamp(${to}) AND t.before<>t.after
    )
    SELECT day::text,status,sum(delta)::int AS delta FROM deltas GROUP BY day,status ORDER BY day`, values,
  );
  const counts = new Map<string, number>();
  let next = 0;
  const points = days.map(({day,end}) => {
    while (deltas[next]?.day === day) {
      const {status,delta} = deltas[next++]!;
      counts.set(status,(counts.get(status) ?? 0) + delta);
    }
    const totals = new Array<number>(columns.length).fill(0);
    for (const [status,count] of counts) {
      const column = valueAt(timeline.get(status),end-1);
      if (column != null) totals[column] = totals[column]! + count;
    }
    return {day,counts:totals};
  });
  return {kind:'flow',columns,points:points.filter((_point,index) => days[index]!.workday)};
}

const controlLimit = 1000;
const categoryCodes = {todo:0,in_progress:1,done:2};

type WorkingDuration = (end: string, predicate: string) => string;

function stableCycles(states: string, to: string, duration: WorkingDuration) {
  // Retain only compact category codes in the history sort.
  return `events AS (
    SELECT h.issue_id,h.created_at AS at,h.id,i.created_at AS created,
      coalesce((${states}::jsonb->>(h.new_value #>> '{}'))::int,${categoryCodes.todo}) AS after,
      coalesce((${states}::jsonb->>(h.old_value #>> '{}'))::int,${categoryCodes.todo}) AS before
    FROM issue_history h JOIN project_issues i ON i.id=h.issue_id
    WHERE h.field='statusId' AND jsonb_typeof(h.new_value)='string' AND h.created_at<to_timestamp(${to})
    OFFSET 0
  ), histories AS (
    SELECT issue_id,at,after,
      lead(at) OVER history AS next_event,
      greatest(created,lag(at) OVER history) AS since,
      lag(after,1,before) OVER history AS before
    FROM events
    WINDOW history AS (PARTITION BY issue_id ORDER BY at,id)
  ), cycles AS (
    SELECT issue_id,
      max(at) FILTER (WHERE after=${categoryCodes.done} AND before<>${categoryCodes.done}) AS completed,
      ${duration('at', 'before=' + categoryCodes.in_progress + ' AND at>since')} AS seconds
    FROM histories GROUP BY issue_id
    HAVING bool_or(next_event IS NULL AND after=${categoryCodes.done})
  )`;
}

function mutableCycles(projectFilter: string, to: string, duration: WorkingDuration) {
  // Intersect each issue status with workflow category revisions. Publication can
  // start or end a cycle without writing an issue status transition.
  return `histories AS MATERIALIZED (
    SELECT h.issue_id,h.created_at AS at,i.created_at AS created,
      h.old_value #>> '{}' AS before,h.new_value #>> '{}' AS after,
      row_number() OVER history AS sequence,
      lead(h.created_at) OVER history AS next_at
    FROM issue_history h JOIN project_issues i ON i.id=h.issue_id
    WHERE h.field='statusId' AND jsonb_typeof(h.new_value)='string'
    WINDOW history AS (PARTITION BY h.issue_id ORDER BY h.created_at,h.id)
  ), states AS (
    SELECT i.id AS issue_id,i.created_at AS since,least(h.at,to_timestamp(${to})) AS until,
      coalesce(h.before,i.status_id::text) AS status
    FROM project_issues i LEFT JOIN histories h ON h.issue_id=i.id AND h.sequence=1
    UNION ALL
    SELECT h.issue_id,greatest(h.at,h.created),least(h.next_at,to_timestamp(${to})),h.after
    FROM histories h WHERE h.at<to_timestamp(${to})
  ), revisions AS (
    SELECT status_id::text AS status,category,at AS since,
      lead(at,1,'infinity') OVER (PARTITION BY status_id ORDER BY at) AS until
    FROM report_status_categories WHERE ${projectFilter} AND at<to_timestamp(${to})
  ), segments AS (
    SELECT s.issue_id,r.category,greatest(s.since,r.since) AS since,least(s.until,r.until) AS until
    FROM states s JOIN revisions r USING(status)
    WHERE greatest(s.since,r.since)<least(s.until,r.until)
  ), phases AS (
    SELECT *,lag(category) OVER path AS previous,lead(category) OVER path AS next
    FROM segments WINDOW path AS (PARTITION BY issue_id ORDER BY since)
  ), cycles AS (
    SELECT issue_id,
      max(since) FILTER (WHERE category='done' AND previous IS DISTINCT FROM 'done') AS completed,
      ${duration('until', "category='in_progress'")} AS seconds
    FROM phases GROUP BY issue_id
    HAVING bool_or(next IS NULL AND category='done')
  )`;
}

export async function readControl(
  client: PoolClient, access: AccessService, actor: Actor, project: string | null, days: Boundary[], categories: StatusCategories,
  bindRows?: (bind: (value: unknown) => string) => string, calendar?: BoardCalendar | null,
): Promise<ControlReport> {
  const start = days[0]!.start;
  const end = days.at(-1)!.end;
  const scope = visibleIssues(access, actor);
  const values: unknown[] = bindRows ? [] : [...scope.values];
  const bind = (value: unknown) => '$' + values.push(value);
  const visible = bindRows ? bindRows(bind) : scope.sql;
  const projectFilter = reportProjectPredicate(access, actor, project, bind, 'project_id');
  const from = '$' + values.push(start / 1000);
  const to = '$' + values.push(end / 1000);
  const stable = [...categories.values()].every(revisions => revisions[0]?.at === -Infinity &&
    (revisions[1] === undefined || revisions[1].at >= end));
  const workingTime = calendar && [bind(calendar.timeZone),bind(calendar.weekdays) + '::int[]',bind(calendar.holidays) + '::date[]'].join(',');
  const duration: WorkingDuration = (stop, predicate) => workingTime
    ? `sum(board_working_time(${stop},${workingTime})-board_working_time(since,${workingTime})) FILTER (WHERE ${predicate})`
    : `extract(epoch FROM sum(${stop}-since) FILTER (WHERE ${predicate}))`;
  const cycles = stable
    ? stableCycles('$' + values.push(JSON.stringify(Object.fromEntries(
      [...categories].map(([id,revisions]) => [id,categoryCodes[revisions[0]!.value]]),
    ))), to, duration)
    : mutableCycles(projectFilter,to,duration);

  type Result = Omit<ControlReport, 'kind' | 'points' | 'truncated'> & {
    points: (Omit<ControlReport['points'][number], 'at'> & {completion: number})[];
  };
  // Use full-population prefix sums to recover the exact moments of each sampled point's centered window.
  // Take one point per occupied time bucket and retain both ends of the observed span.
  const sql = `WITH visible AS NOT MATERIALIZED (${visible}),
    project_issues AS ${stable ? 'NOT MATERIALIZED' : 'MATERIALIZED'} (
      SELECT id,created_at,status_id FROM visible WHERE ${projectFilter} AND created_at<to_timestamp(${to})
    ), ${cycles}, observations AS MATERIALIZED (
      SELECT issue_id,completed,seconds FROM cycles
      WHERE completed>=to_timestamp(${from}) AND seconds>0
    ), stats AS (
      SELECT count(*)::int AS total,greatest(2,count(*)::int/10) AS radius,
        date_part('epoch',min(completed)) AS earliest,
        date_part('epoch',max(completed)) AS latest,
        avg(seconds::float8)/86400 AS average,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds::float8)/86400 AS median,
        stddev_pop(seconds::float8)/86400 AS deviation
      FROM observations
    ), cumulative AS MATERIALIZED (
      SELECT issue_id,completed,seconds,row_number() OVER chronological AS position,
        sum(seconds) OVER chronological AS duration_sum,
        sum(seconds*seconds) OVER chronological AS squares_sum
      FROM observations
      WINDOW chronological AS (ORDER BY completed,issue_id ROWS UNBOUNDED PRECEDING)
    ), buckets AS (
      SELECT issue_id,completed,seconds,position,CASE
        WHEN (SELECT total FROM stats)<=${controlLimit} THEN position
        WHEN (SELECT earliest=latest FROM stats) THEN 1+(position-1)*${controlLimit}/(SELECT total FROM stats)
        ELSE least(${controlLimit},width_bucket(date_part('epoch',completed),
          (SELECT earliest FROM stats),(SELECT latest FROM stats),${controlLimit}))
      END AS bucket
      FROM cumulative
    ), sample AS MATERIALIZED (
      SELECT DISTINCT ON (bucket) issue_id,completed,seconds,position
      FROM buckets
      ORDER BY bucket,CASE WHEN bucket=${controlLimit} THEN -position ELSE position END
    ), rolling AS (
      SELECT sample.*,
        upper_bound.position-greatest(0,sample.position-(SELECT radius FROM stats)-1) AS size,
        upper_bound.duration_sum-coalesce(lower_bound.duration_sum,0) AS duration_sum,
        upper_bound.squares_sum-coalesce(lower_bound.squares_sum,0) AS squares_sum
      FROM sample JOIN cumulative upper_bound
        ON upper_bound.position=least((SELECT total FROM stats),sample.position+(SELECT radius FROM stats))
      LEFT JOIN cumulative lower_bound ON lower_bound.position=sample.position-(SELECT radius FROM stats)-1
    )
    SELECT stats.total,stats.average,stats.median,stats.deviation,
      coalesce((SELECT json_agg(point ORDER BY position) FROM (
        SELECT rolling.position,i.id,p.key || '-' || i.number AS key,i.title,
          date_part('epoch',completed)*1000 AS completion,seconds::float8/86400 AS days,
          duration_sum::float8/size/86400 AS average,
          sqrt((size*squares_sum-duration_sum*duration_sum)::float8)/size/86400 AS deviation
        FROM rolling
        JOIN LATERAL (SELECT id,title,number,project_id FROM issues WHERE id=rolling.issue_id OFFSET 0) i ON true
        JOIN projects p ON p.id=i.project_id
      ) point),'[]'::json) AS points
    FROM stats`;
  const {rows:[result]} = await client.query<Result>(sql, values);
  const {points:sample,...statistics} = result!;
  const points = sample.map(({completion,id,key,title,days,average,deviation}) => ({
    id,key,title,days,average,deviation,at:new Date(completion).toISOString(),
  }));
  return {kind:'control',...statistics,points,truncated:points.length<statistics.total};
}
