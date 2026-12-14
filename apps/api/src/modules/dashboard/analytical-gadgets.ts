import type { Actor, DashboardWidget, DashboardWidgetData } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { ApiError } from '../../core';
import { commentAudienceCte, commentAudienceSql } from '../../core/comment-audience';
import type { QueryService } from '../query';
import { allowedDateTypes, dashboardDateColumns, dashboardDateFieldId } from './dates';
import { preferDashboardHeap } from './scan-policy';

type Plan = Awaited<ReturnType<Parameters<Parameters<QueryService['matchSnapshot']>[1]>[1]>>;
type WidgetRow = DashboardWidgetData['rows'][number];
type Interval = 'day' | 'week' | 'month';
type StatusWidget = Extract<DashboardWidget, { kind: 'averageTimeInStatus' | 'averageTimesInStatus' }>;
type SinceWidget = Extract<DashboardWidget, { kind: 'timeSince' }>;
type AgeWidget = Extract<DashboardWidget, { kind: 'averageAge' }>;
type Bind = (value: unknown) => string;

const unitSeconds = {
  hours: 3600, days: 86400, weeks: 604800, months: 2629746, quarters: 7889238, years: 31556952,
};

export function analyticalGadgetReference(widget: DashboardWidget) {
  switch (widget.kind) {
    case 'averageTimeInStatus':
    case 'averageTimesInStatus':
      return widget.statusId;
    case 'calendar':
    case 'timeSince':
      return dashboardDateFieldId(widget);
  }
}

export async function validateAnalyticalGadget(client: PoolClient, widget: DashboardWidget, projectIds: readonly string[]) {
  const id = analyticalGadgetReference(widget);
  if (!id) return;
  const dateReference = widget.kind === 'timeSince' || widget.kind === 'calendar';
  const sql = dateReference
    ? `SELECT d.kind FROM customfield_definitions d WHERE d.id=$1 AND d.kind IN ('date','datetime') AND EXISTS (
        SELECT FROM issue_types t WHERE t.project_id=ANY($2::uuid[]) AND customfield_visible(d,t.project_id,t.id)
      )`
    : 'SELECT NULL AS kind FROM issue_status_history_names WHERE id=$1 AND project_id=ANY($2::uuid[])';
  const {rows: [reference]} = await client.query<{kind: 'date' | 'datetime' | null}>(sql, [id, projectIds]);
  if (!reference)
    throw new ApiError(404, 'NOT_FOUND', dateReference ? 'Date field not found' : 'Issue status not found');
  return reference.kind;
}

const bucket = (interval: Interval, date: string) => `date_trunc('${interval}',(${date})::timestamp)::date`;
const fromDate = (days: number) => `(current_date - ${days - 1})`;
const inPeriod = (date: string, days: number) =>
  `${date} >= ${fromDate(days)}::timestamptz AND ${date} < (current_date+1)::timestamptz`;

function buckets(days: number, interval: Interval) {
  return `buckets AS (
    SELECT b::date AS day,b + interval '1 ${interval}' AS next_day
    FROM generate_series(${bucket(interval, fromDate(days))}::timestamp,
      ${bucket(interval, 'current_date')}::timestamp,interval '1 ${interval}') b
  )`;
}

function counts(interval: Interval, days: number, observations: string, cumulative: boolean) {
  const count = cumulative ? 'sum(coalesce(t.count,0)) OVER (ORDER BY b.day)::int' : 'coalesce(t.count,0)';
  return `WITH ${buckets(days, interval)}, totals AS (
    SELECT ${bucket(interval, 'd.moment')} AS day,count(*)::int AS count FROM (${observations}) d
    WHERE d.moment >= ${fromDate(days)} AND d.moment <= current_date GROUP BY 1
  )
  SELECT to_char(b.day,'YYYY-MM-DD') AS day,${count} AS count
  FROM buckets b LEFT JOIN totals t USING(day) ORDER BY b.day`;
}

function mean(interval: Interval, days: number, observations: string) {
  return `WITH ${buckets(days, interval)}, totals AS (
    SELECT ${bucket(interval, 'd.moment')} AS day,avg(d.value)::float8 AS value,count(*)::int AS count
    FROM (${observations}) d GROUP BY 1
  )
  SELECT to_char(b.day,'YYYY-MM-DD') AS day,t.value,coalesce(t.count,0) AS count
  FROM buckets b LEFT JOIN totals t USING(day) ORDER BY b.day`;
}

// Carry forward the count and sum of creation timestamps of open issues.
// Each issue contributes two deltas, regardless of the number of buckets.
function ageSql(plan: Plan, widget: AgeWidget) {
  const { days, interval, unit = 'days' } = widget;
  const firstBucket = bucket(interval, fromDate(days));
  const matched = plan.selectMatches('i.created_at,i.resolved_at');
  return `WITH ${buckets(days, interval)}, dated AS (
    SELECT m.created_at::date AS opened_day,
      CASE WHEN m.resolved_at<=now() THEN m.resolved_at::date END AS closed_day,
      date_part('epoch',m.created_at) AS epoch
    FROM (${matched}) m
    WHERE m.created_at<=now() AND (m.resolved_at IS NULL OR m.resolved_at>=${firstBucket}::timestamptz)
  ), daily AS (
    SELECT CASE WHEN grouping(opened_day)=0 THEN opened_day ELSE closed_day END AS day,
      CASE WHEN grouping(opened_day)=0 THEN count(*) ELSE -count(*) END AS count,
      CASE WHEN grouping(opened_day)=0 THEN sum(epoch) ELSE -sum(epoch) END AS created_epoch
    FROM dated GROUP BY GROUPING SETS ((opened_day),(closed_day))
  ), deltas AS (
    SELECT greatest(${firstBucket},${bucket(interval, 'd.day')}) AS day,sum(d.count) AS count,
      sum(d.created_epoch) AS created_epoch FROM daily d WHERE d.day IS NOT NULL
    GROUP BY 1
  ), ages AS (
    SELECT b.day,least(b.next_day::timestamptz,now()) AS at,
      sum(coalesce(d.count,0)) OVER (ORDER BY b.day) AS count,
      sum(coalesce(d.created_epoch,0)) OVER (ORDER BY b.day) AS epoch
    FROM buckets b LEFT JOIN deltas d USING(day)
  )
  SELECT to_char(day,'YYYY-MM-DD') AS day,
    ((date_part('epoch',at)-epoch/nullif(count,0))/${unitSeconds[unit]})::float8 AS value,count::int
  FROM ages ORDER BY day`;
}

function statusSql(plan: Plan, widget: StatusWidget, projectIds: readonly string[], bind: Bind) {
  const { days, interval } = widget;
  const status = bind(widget.statusId);
  const readableProjects = bind(projectIds);
  const matched = plan.selectMatches('i.id,i.created_at,i.resolved_at,i.status_id');
  const target = status + '::uuid';
  const historyValue = bind(JSON.stringify(widget.statusId.toLowerCase())) + '::jsonb';
  const duration = widget.kind === 'averageTimeInStatus';
  const previous = duration ? 'coalesce(lag(h.in_status) OVER history,h.was_in_status)' : 'h.was_in_status';
  // An entry adds the time from the change to resolution. The exit subtracts
  // the same remaining time from its later boundary, leaving the visit length.
  const changed = duration
    ? `greatest(sum(
        (in_status::int-previous::int)*date_part('epoch',resolved_at-created_at)
        + CASE WHEN sequence=1 AND previous THEN date_part('epoch',resolved_at-opened_at) ELSE 0 END
      ),0)/86400`
    : `count(*) FILTER (WHERE in_status) + count(*) FILTER (WHERE sequence=1 AND previous)`;
  const unchanged = duration ? "date_part('epoch',m.resolved_at-m.created_at)/86400" : '1';
  // Use the indexed status values to replay issues that actually visited the
  // requested status. The complete cohort still supplies the denominator.
  // Batch the replay reads and use a full join to keep stale estimates from
  // turning each affected issue into a separate history lookup.
  // Group resolution records separately so the status window sorts only
  // transitions, with the old and new status reduced to booleans.
  return `WITH ${buckets(days, interval)}, resolved AS MATERIALIZED (
    SELECT m.id,m.created_at,m.resolved_at,${bucket(interval, 'm.resolved_at')} AS day,
      CASE WHEN m.status_id=${target} THEN ${unchanged} ELSE 0 END AS baseline
    FROM (${matched}) m WHERE ${inPeriod('m.resolved_at', days)} AND m.resolved_at>=m.created_at
  ), touched AS (
    SELECT issue_id FROM issue_history WHERE field='statusId' AND old_value=${historyValue}
    UNION
    SELECT issue_id FROM issue_history WHERE field='statusId' AND new_value=${historyValue}
  ), tracked AS MATERIALIZED (
    SELECT id,created_at,resolved_at,day,baseline FROM (
      SELECT m.*,t.issue_id AS touched_id FROM resolved m FULL JOIN touched t ON t.issue_id=m.id OFFSET 0
    ) q WHERE id IS NOT NULL AND touched_id IS NOT NULL
  ), selected_history AS (
    SELECT issue_id,id,field,created_at,old_value,new_value
    FROM issue_history
    WHERE issue_id=ANY(ARRAY(SELECT id FROM tracked))
      AND field IN ('statusId','resolvedAt')
      AND (reference_project_id IS NULL OR reference_project_id=ANY(${readableProjects}::uuid[]))
  ), replay AS MATERIALIZED (
    SELECT h.issue_id,h.id,h.field,h.created_at,h.old_value,h.new_value,
      h.opened_at,h.resolved_at,h.day,h.baseline
    FROM (
      SELECT h.*,m.id AS tracked_id,m.created_at AS opened_at,m.resolved_at,m.day,m.baseline
      FROM selected_history h FULL JOIN tracked m ON m.id=h.issue_id OFFSET 0
    ) h
    WHERE h.id IS NOT NULL AND h.tracked_id IS NOT NULL AND h.created_at>=h.opened_at
  ), recorded_resolutions AS (
    SELECT issue_id,max(created_at) AS recorded_at FROM replay WHERE field='resolvedAt' AND new_value=
      to_jsonb(to_char(resolved_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    GROUP BY issue_id
  ), status_changes AS (
    SELECT issue_id,id,created_at,opened_at,resolved_at,day,baseline,
      new_value=${historyValue} AS in_status,old_value=${historyValue} AS was_in_status
    FROM (
      SELECT h.*,r.recorded_at FROM replay h FULL JOIN recorded_resolutions r ON r.issue_id=h.issue_id OFFSET 0
    ) h
    WHERE field='statusId' AND jsonb_typeof(new_value)='string' AND created_at<=greatest(resolved_at,recorded_at)
  ), changes AS (
    SELECT h.issue_id,least(h.created_at,h.resolved_at) AS created_at,
      ${previous} AS previous,h.in_status,
      h.opened_at,h.resolved_at,h.day,h.baseline,row_number() OVER history AS sequence
    FROM status_changes h
    WINDOW history AS (PARTITION BY h.issue_id ORDER BY h.created_at,h.id)
  ), visits AS (
    SELECT min(day) AS day,${changed} - min(baseline) AS adjustment FROM changes
    GROUP BY issue_id
  ), adjustments AS (
    SELECT day,sum(adjustment) AS total FROM visits GROUP BY day
  ), cohorts AS (
    SELECT day,count(*)::int AS count,sum(baseline) AS total FROM resolved GROUP BY day
  )
  SELECT to_char(b.day,'YYYY-MM-DD') AS day,(c.total+coalesce(a.total,0))::float8/c.count AS value,
    coalesce(c.count,0) AS count
  FROM buckets b LEFT JOIN cohorts c USING(day) LEFT JOIN adjustments a USING(day) ORDER BY b.day`;
}

type BubbleWidget = Extract<DashboardWidget, { kind: 'bubble' }>;
const bubbleLimit = 200;
const bubblePreviewLimit = bubbleLimit * 8;

const widgetCommentAudience = (person: string, projects: string) =>
  commentAudienceCte(person,`SELECT unnest(${projects}::uuid[]) AS project_id`);

function bubbleSql(plan: Plan, {days, sizeBy}: BubbleWidget, preview: boolean, audience: string) {
  const matched = plan.selectMatches('i.id,i.created_at,i.resolved_at,i.project_id');
  const newest = preview ? `newest AS MATERIALIZED (
    SELECT id FROM issues WHERE deleted_at IS NULL AND archived_at IS NULL
      AND created_at<=now()
    ORDER BY created_at DESC NULLS LAST,id DESC LIMIT ${bubblePreviewLimit}
  ), ` : '';
  const prefix = preview ? 'AND m.id=ANY(ARRAY(SELECT id FROM newest))' : '';
  const chart = `SELECT key,title,"ageDays",comments,participants,votes,${sizeBy} AS size
    FROM coordinates ORDER BY created_at DESC,id DESC`;
  const result = preview
    ? `SELECT (SELECT count(*)::int FROM newest) AS scanned,ARRAY(SELECT to_jsonb(point) FROM (${chart}) point) AS points`
    : chart;
  return `WITH ${audience}, ${newest}open AS MATERIALIZED (
    SELECT id,created_at,project_id FROM (${matched}) m WHERE m.resolved_at IS NULL AND m.created_at<=now()
      ${prefix} ORDER BY m.created_at DESC,m.id DESC LIMIT ${bubbleLimit}
  ), discussion AS (
    SELECT c.issue_id,count(*)::int AS comments,count(DISTINCT c.author_id)::int AS participants
    FROM open i JOIN comment_audience ca ON ca.project_id=i.project_id
    CROSS JOIN LATERAL (
      SELECT c.issue_id,c.author_id FROM issue_comments c WHERE c.issue_id=i.id
        AND c.created_at >= ${fromDate(days)}::timestamptz AND c.created_at<=now()
        AND ${commentAudienceSql('c','ca.keys')} OFFSET 0
    ) c GROUP BY c.issue_id
  ), coordinates AS (
    SELECT m.id,p.key||'-'||i.number AS key,i.title,m.created_at,(current_date-m.created_at::date)::int AS "ageDays",
      coalesce(d.comments,0) AS comments,coalesce(d.participants,0) AS participants,i.votes_count AS votes
    FROM open m JOIN issues i ON i.id=m.id JOIN projects p ON p.id=i.project_id LEFT JOIN discussion d ON d.issue_id=m.id
  ) ${result}`;
}

async function bubbleGadget(client: PoolClient, plan: Plan, widget: BubbleWidget, values: unknown[], audience: string) {
  // Use the creation index to bound candidate discovery for a dense filter.
  // If some of the top 200 matches may rank below that prefix, read the exact set.
  const {rows: [preview]} = await client.query<{scanned: number; points: WidgetRow[]}>(
    bubbleSql(plan, widget, true, audience), values,
  );
  if (preview!.points.length === bubbleLimit || preview!.scanned < bubblePreviewLimit) return preview!.points;
  await preferDashboardHeap(client, plan);
  const {rows} = await client.query<WidgetRow>(bubbleSql(plan, widget, false, audience), values);
  return rows;
}

function recentlyCreatedSql(plan: Plan, {days, interval}: Extract<DashboardWidget, { kind: 'recentlyCreated' }>) {
  const matched = plan.selectMatches('i.created_at,i.resolved_at');
  return `WITH ${buckets(days, interval)}, totals AS (
    SELECT ${bucket(interval, 'm.created_at')} AS day,count(*)::int AS created,
      count(*) FILTER (WHERE m.resolved_at IS NOT NULL)::int AS resolved
    FROM (${matched}) m WHERE ${inPeriod('m.created_at', days)} GROUP BY 1
  )
  SELECT to_char(b.day,'YYYY-MM-DD') AS day,coalesce(t.created,0) AS created,coalesce(t.resolved,0) AS resolved,
    coalesce(t.created-t.resolved,0) AS unresolved FROM buckets b LEFT JOIN totals t USING(day) ORDER BY b.day`;
}

function resolutionSql(plan: Plan, {days, interval, unit = 'days'}: Extract<DashboardWidget, { kind: 'resolutionTime' }>) {
  const matched = plan.selectMatches('i.created_at,i.resolved_at');
  return mean(interval, days, `SELECT resolved_at AS moment,extract(epoch FROM resolved_at-created_at)/${unitSeconds[unit]} AS value
    FROM (${matched}) m WHERE ${inPeriod('m.resolved_at', days)} AND m.resolved_at>=m.created_at`);
}

function sinceSql(plan: Plan, widget: SinceWidget, projectIds: readonly string[], bind: Bind) {
  const { days, interval, dateField, cumulative = false } = widget;
  const fieldId = dashboardDateFieldId(widget);
  if (!fieldId) {
    const observations = plan.selectMatches(dashboardDateColumns[dateField as keyof typeof dashboardDateColumns] + '::date AS moment');
    return counts(interval, days, observations, cumulative);
  }
  const field = bind(fieldId);
  const allowedProjects = bind(projectIds);
  const matched = plan.selectMatches('i.id,i.type_id');
  return counts(interval, days, `WITH allowed_types AS MATERIALIZED (
    ${allowedDateTypes(field, allowedProjects)}
  )
  SELECT coalesce(v.date_value,v.time_value::date) AS moment FROM (${matched}) m
  JOIN allowed_types t ON t.id=m.type_id JOIN customfield_values v ON v.issue_id=m.id AND v.field_id=${field}::uuid`, cumulative);
}

function firstResponseSql(plan: Plan, {days, interval}: Extract<DashboardWidget, { kind: 'timeToFirstResponse' }>, audience: string) {
  const matched = plan.selectMatches('i.id,i.author_id,i.created_at,i.project_id');
  const start = fromDate(days)+'::timestamptz';
  return mean(interval, days, `WITH ${audience}, recent AS MATERIALIZED (
      SELECT c.issue_id,c.author_id,c.created_at,c.visibility_kind,c.visibility_target
      FROM issue_comments c WHERE c.created_at>=${start} AND c.created_at<=now()
      ORDER BY c.created_at DESC,c.id DESC
    ), responses AS (
      SELECT c.issue_id,q.author_id,q.created_at,ca.keys,min(c.created_at) AS first_at
      FROM recent c JOIN (${matched}) q ON q.id=c.issue_id
      JOIN comment_audience ca ON ca.project_id=q.project_id
      WHERE c.author_id<>q.author_id AND c.created_at>=q.created_at AND ${commentAudienceSql('c','ca.keys')}
      GROUP BY c.issue_id,q.author_id,q.created_at,ca.keys
    )
    SELECT first_at AS moment,extract(epoch FROM first_at-created_at)/3600 AS value
    FROM responses r WHERE r.created_at>=${start} OR NOT EXISTS (
      SELECT FROM issue_comments p WHERE p.issue_id=r.issue_id AND p.created_at<${start}
        AND p.created_at>=r.created_at AND p.author_id<>r.author_id AND ${commentAudienceSql('p','r.keys')}
    )`);
}

function analyticalSql(plan: Plan, widget: DashboardWidget, projectIds: readonly string[], bind: Bind, actor: Actor) {
  switch (widget.kind) {
    case 'averageAge': return ageSql(plan, widget);
    case 'averageTimeInStatus':
    case 'averageTimesInStatus': return statusSql(plan, widget, projectIds, bind);
    case 'recentlyCreated': return recentlyCreatedSql(plan, widget);
    case 'resolutionTime': return resolutionSql(plan, widget);
    case 'timeSince': return sinceSql(plan, widget, projectIds, bind);
    case 'timeToFirstResponse': return firstResponseSql(plan, widget, widgetCommentAudience(bind(actor.id),bind(projectIds)));
  }
}

export async function analyticalGadget(client: PoolClient, plan: Plan, widget: DashboardWidget, actor: Actor, projectIds: readonly string[]) {
  const values = [...plan.values];
  const bind = (value: unknown) => '$' + values.push(value);
  if (widget.kind === 'bubble') return bubbleGadget(client, plan, widget, values, widgetCommentAudience(bind(actor.id),bind(projectIds)));
  const sql = analyticalSql(plan, widget, projectIds, bind, actor);
  if (!sql) return undefined;
  await validateAnalyticalGadget(client, widget, projectIds);
  if (widget.kind !== 'timeToFirstResponse') await preferDashboardHeap(client, plan);
  const {rows} = await client.query<WidgetRow>(sql, values);
  return rows;
}
