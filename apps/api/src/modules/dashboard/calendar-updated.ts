import type {QueryService} from '../query';
import {calendarEventGroups, type CalendarMonth} from './calendar-window';

type Prepare = Parameters<Parameters<QueryService['matchSnapshot']>[1]>[1];
type Plan = Awaited<ReturnType<Prepare>>;

export function hasProjectedUpdates(months: CalendarMonth[], projects: string, partitioned: boolean) {
  // Requested months are adjacent. A single range stays an index condition
  // even when answering the three-month default, unlike OR-ed ranges.
  const start = months.length === 1 ? months[0]!.start : `least(${months.map(month => month.start).join(',')})`;
  const end = months.length === 1 ? months[0]!.end : `greatest(${months.map(month => month.end).join(',')})`;
  if (!partitioned) return `(SELECT u.utc_day FROM dashboard_calendar_updates u
    WHERE u.project_id=ANY(${projects}::uuid[]) AND u.utc_day>=${start}-1 AND u.utc_day<=${end}
    ORDER BY u.utc_day LIMIT 1) IS NOT NULL`;
  return `EXISTS (SELECT FROM unnest(${projects}::uuid[]) source_project(id) CROSS JOIN LATERAL (
    SELECT 1 FROM dashboard_calendar_updates u
    WHERE (u.project_id,u.utc_day) BETWEEN (source_project.id,${start}-1) AND (source_project.id,${end})
    ORDER BY u.project_id,u.utc_day LIMIT 1
  ) first_update)`;
}

export function projectedUpdateEvents(plan: Plan, month: CalendarMonth, projects: string, partitioned: boolean) {
  // A filtered source can need several days to fill the page. Batch nearby
  // local days together so their overlapping UTC candidates are read once.
  return calendarEventGroups(month, hasProjectedUpdates([month], projects, partitioned), partitioned ? 3 : 1, (start, end, limit) => {
    // Keep an extra UTC day on each side. The live timestamp resolves
    // ambiguous local midnights and edits made within the same UTC day.
    const days = `generate_series((${start}-1)::timestamp,${end}::timestamp,interval '1 day') AS dates(utc_day)`;
    const from = partitioned ? `unnest(${projects}::uuid[]) source_project(id) CROSS JOIN ${days}` : days;
    const scope = partitioned ? 'u.project_id=source_project.id' : `u.project_id=ANY(${projects}::uuid[])`;
    const ids = `ARRAY(SELECT u.issue_id FROM ${from} CROSS JOIN LATERAL (
      SELECT u.issue_id FROM dashboard_calendar_updates u WHERE u.utc_day=dates.utc_day::date AND ${scope} OFFSET 0
    ) u)`;
    const liveDay = 'i.updated_at::date';
    const match = plan.selectBoundedMatches('i.id,i.project_id,i.number,i.title,' + liveDay + ' AS day',
      `${liveDay}>=${start} AND ${liveDay}<${end}`, undefined, ids);
    return `SELECT m.* FROM (${match}) m ORDER BY m.day,m.number,m.id LIMIT ${limit}`;
  });
}
