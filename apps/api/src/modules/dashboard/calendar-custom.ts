import type { QueryService } from '../query';
import { calendarProjectBounds, calendarSourceProbe, calendarSourceRows } from './calendar-source';
import { calendarIssueEvents, calendarMonthLimit, type CalendarMonth } from './calendar-window';

type Prepare = Parameters<Parameters<QueryService['matchSnapshot']>[1]>[1];
type Plan = Awaited<ReturnType<Prepare>>;

const eventCount = calendarMonthLimit + 1;
const columns = 'i.id,i.project_id,i.number,i.title';
const visibleType = 'i.type_id IN (SELECT id FROM allowed_types)';

function dayRange(value: string, day: string, dateOnly: boolean) {
  if (dateOnly) return `${value}=${day}`;
  // Use UTC bounds for the index and keep the exact local date separately.
  // The chosen UTC offset at a local midnight may miss an ambiguous midnight.
  const utc = (date: string) => `(${date})::timestamp AT TIME ZONE 'UTC'`;
  return `${value}>=${utc(day + '-1')} AND ${value}<${utc(day + '+2')} AND ${value}::date=${day}`;
}

function existenceRange(window: CalendarMonth, value: string, dateOnly: boolean) {
  if (dateOnly) return window.days(value);
  return `${value}>=(${window.start}-1)::timestamp AT TIME ZONE 'UTC'
    AND ${value}<(${window.end}+1)::timestamp AT TIME ZONE 'UTC'`;
}

export function calendarCustomScan(
  windows: CalendarMonth[], plan: Plan, field: string, dateOnly: boolean, projects: string,
) {
  const value = dateOnly ? 'v.date_value' : 'v.time_value';
  const fieldMatch = `v.field_id=${field}::uuid`;
  const candidates = `FROM customfield_values v WHERE ${fieldMatch}`;
  const inWindow = (window: CalendarMonth) => dateOnly ? window.days(value) : window.times(value);
  const hasDates = (window: CalendarMonth) =>
    `(SELECT ${value} ${candidates} AND ${existenceRange(window, value, dateOnly)} ORDER BY ${value} LIMIT 1) IS NOT NULL`;
  const eligible = `i.project_id=ANY(${projects}::uuid[]) AND ${visibleType}`;
  // Keep the field's context out of the source probe's physical predicate.
  // Otherwise a broad type index can outrank a selective TQL index.
  const probe = calendarSourceProbe(plan, projects, columns + ',i.type_id', 'true', windows.map(hasDates).join(' OR '));
  const matchingIssues = plan.selectBoundedMatches(columns, eligible, undefined,
    'ARRAY(SELECT issue_id FROM calendar_custom_day_values)');
  const projectBounded = plan.hasProjectFilter && !plan.indexedCandidates && !plan.indexedPage;
  const projectBounds = projectBounded ? `calendar_custom_project_bounds AS MATERIALIZED (
      ${calendarProjectBounds(projects)}
    ), ` : '';
  const budget = `(SELECT coalesce(sum(last_number),0) FROM calendar_custom_project_bounds)`;
  const candidateCount = projectBounded ? '(SELECT count(*) FROM calendar_custom_day_values)' : '0::bigint';
  const overflow = projectBounded ? `coalesce(d.checked+${candidateCount}>${budget},false)` : 'false';
  const source = projectBounded && plan.selectSourceProbe(columns,
    `${visibleType} AND i.number BETWEEN 1 AND source_project.last_number`, 'source_project.project_id');
  const sparseValues = plan.exactKeys
    ? `SELECT m.id AS issue_id,v.moment AS ${dateOnly ? 'date_value' : 'time_value'}
       FROM (SELECT id FROM calendar_custom_visible_source WHERE ${probe.sparse} OFFSET 0) m
       CROSS JOIN LATERAL (SELECT ${value} AS moment ${candidates} AND v.issue_id=m.id LIMIT 1) v`
    : `SELECT v.issue_id,${value} ${candidates} AND ${probe.sparse}
       AND v.issue_id=ANY(ARRAY(SELECT id FROM calendar_custom_visible_source))`;
  // An indexed empty window skips the source. When the source can be read
  // within the probe, check its field values once for all requested months.
  const sparseCtes = probe.ctes && `${probe.ctes}calendar_custom_visible_source AS MATERIALIZED (
      SELECT id,project_id,number,title FROM ${calendarSourceRows} WHERE type_id IN (SELECT id FROM allowed_types)
    ), calendar_custom_values AS MATERIALIZED (
      ${sparseValues}
    ), calendar_custom_sparse AS MATERIALIZED (
      SELECT m.*,${value}::date AS day
      FROM calendar_custom_visible_source m JOIN calendar_custom_values v ON v.issue_id=m.id
      WHERE ${windows.map(window => `(${inWindow(window)})`).join(' OR ')}
    ), `;
  // A larger source walks date groups and stops at the day that fills the page.
  // If other projects dominate that date range, finish the rest of the month
  // from the source instead. Its stored issue numbers bound the switch cost.
  const events = (window: CalendarMonth) => `WITH RECURSIVE calendar_custom_days(day, matched, checked, overflow, ids, projects, numbers, titles) AS (
      SELECT ${window.start}-1,0,0::bigint,false,ARRAY[]::uuid[],ARRAY[]::uuid[],ARRAY[]::int[],ARRAY[]::text[]
      WHERE CASE WHEN ${probe.sparse} THEN false ELSE ${hasDates(window)} END
      UNION ALL
      SELECT d.day+1,d.matched+cardinality(picked.ids),d.checked+picked.checked,picked.overflow,
        picked.ids,picked.projects,picked.numbers,picked.titles
      FROM calendar_custom_days d CROSS JOIN LATERAL (
        WITH calendar_custom_day_values AS MATERIALIZED (
          SELECT v.issue_id ${candidates} AND ${dayRange(value, '(d.day+1)', dateOnly)}
          ${projectBounded ? `ORDER BY ${value},v.issue_id LIMIT ${budget}-d.checked+1` : ''}
        )
        SELECT coalesce(array_agg(m.id),ARRAY[]::uuid[]) AS ids,
          coalesce(array_agg(m.project_id),ARRAY[]::uuid[]) AS projects,
          coalesce(array_agg(m.number),ARRAY[]::int[]) AS numbers,
          coalesce(array_agg(m.title::text),ARRAY[]::text[]) AS titles,
          ${candidateCount} AS checked,${overflow} AS overflow
        FROM (
          SELECT m.* FROM (${matchingIssues}) m
          WHERE NOT (${overflow})
          ORDER BY m.number,m.id LIMIT ${eventCount}-d.matched
        ) m
      ) picked
      WHERE d.day+1<${window.end} AND d.matched<${eventCount} AND NOT d.overflow
    ), calendar_custom_events AS (
      ${probe.ctes ? `(${calendarIssueEvents('m.day', 'calendar_custom_sparse m', window.days('m.day'))}) UNION ALL` : ''}
      SELECT 'issue' AS kind,pick.id,pick.project_id,d.day,pick.number,pick.title
      FROM calendar_custom_days d CROSS JOIN LATERAL unnest(d.ids,d.projects,d.numbers,d.titles) pick(id,project_id,number,title)
      ${source ? `UNION ALL
        SELECT 'issue' AS kind,picked.id,picked.project_id,picked.day,picked.number,picked.title
        FROM (SELECT * FROM calendar_custom_days WHERE overflow) d CROSS JOIN LATERAL (
          SELECT m.id,m.project_id,${value}::date AS day,m.number,m.title
          FROM calendar_custom_project_bounds source_project CROSS JOIN LATERAL (${source}) m
          CROSS JOIN LATERAL (SELECT ${value} ${candidates} AND v.issue_id=m.id LIMIT 1) v
          WHERE ${inWindow(window)} AND ${value}::date>=d.day
          ORDER BY day,m.number,m.id LIMIT ${eventCount}-d.matched
        ) picked` : ''}
    )
    SELECT * FROM calendar_custom_events ORDER BY day,number,id`;
  return {ctes: projectBounds + sparseCtes, events};
}
