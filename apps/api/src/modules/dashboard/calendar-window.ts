export const calendarMonthLimit = 200;

export function calendarUtcBounds(moment: string, start: string, end: string) {
  const utc = (day: string) => `(${day})::timestamp AT TIME ZONE 'UTC'`;
  return `${moment}>=${utc(start + '-1')} AND ${moment}<${utc(end + '+1')}`;
}

export function calendarLocalDayTimes(day: string) {
  const midnight = (offset: number) => `(${day} + ${offset})::timestamptz`;
  const start = midnight(0);
  const end = midnight(1);
  // Use broad bounds around offset changes, where converting local midnight
  // to a timestamp may pick just one of two occurrences or skip it entirely.
  const regular = `(${midnight(-1)}+interval '24 hours'=${start}
    AND ${start}+interval '24 hours'=${end} AND ${end}+interval '24 hours'=${midnight(2)})`;
  const lower = `CASE WHEN ${regular} THEN ${start} ELSE (${day}-1)::timestamp AT TIME ZONE 'UTC' END`;
  const upper = `CASE WHEN ${regular} THEN ${end} ELSE (${day}+2)::timestamp AT TIME ZONE 'UTC' END`;
  return {lower, upper};
}

export function calendarMonth(start: string) {
  const end = `(${start}+interval '1 month')::date`;
  const days = (day: string) => `${day}>=${start} AND ${day}<${end}`;
  const utcTimes = (moment: string) => calendarUtcBounds(moment, start, end);
  // UTC bounds can use the timestamp index even when local midnight is
  // ambiguous. The local date test retains the viewer's exact calendar day.
  const times = (moment: string) => `${utcTimes(moment)} AND ${days(moment + '::date')}`;
  return {start, end, days, times, utcTimes};
}

export type CalendarMonth = ReturnType<typeof calendarMonth>;

export function calendarIssueEvents(moment: string, from: string, where: string) {
  return `SELECT 'issue' AS kind,m.id,m.project_id,${moment}::date AS day,m.number,m.title
    FROM ${from} WHERE ${where}
    ORDER BY day,m.number,m.id LIMIT ${calendarMonthLimit + 1}`;
}

export function calendarEventGroups(
  month: CalendarMonth, hasEvents: string, daysPerGroup: number,
  select: (start: string, end: string, limit: string) => string,
) {
  const end = `least(d.next_day+${daysPerGroup},${month.end})`;
  const limit = `${calendarMonthLimit + 1}-d.matched`;
  const picked = select('d.next_day', end, limit);
  return `WITH RECURSIVE calendar_event_groups(next_day,matched,ids,projects,days,numbers,titles) AS (
      SELECT ${month.start},0,ARRAY[]::uuid[],ARRAY[]::uuid[],ARRAY[]::date[],ARRAY[]::int[],ARRAY[]::text[] WHERE ${hasEvents}
      UNION ALL
      SELECT ${end},d.matched+cardinality(picked.ids),picked.ids,picked.projects,picked.days,picked.numbers,picked.titles
      FROM calendar_event_groups d CROSS JOIN LATERAL (
        SELECT coalesce(array_agg(m.id),ARRAY[]::uuid[]) AS ids,
          coalesce(array_agg(m.project_id),ARRAY[]::uuid[]) AS projects,
          coalesce(array_agg(m.day),ARRAY[]::date[]) AS days,
          coalesce(array_agg(m.number),ARRAY[]::int[]) AS numbers,
          coalesce(array_agg(m.title),ARRAY[]::text[]) AS titles
        FROM (${picked}) m
      ) picked
      WHERE d.next_day<${month.end} AND d.matched<${calendarMonthLimit + 1}
    )
    SELECT 'issue' AS kind,pick.id,pick.project_id,pick.day,pick.number,pick.title
    FROM calendar_event_groups d CROSS JOIN LATERAL
      unnest(d.ids,d.projects,d.days,d.numbers,d.titles) pick(id,project_id,day,number,title)
    ORDER BY pick.day,pick.number,pick.id`;
}
