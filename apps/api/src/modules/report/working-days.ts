import type { BoardCalendar, BurndownReport, BurnupReport } from '@taskcup/shared';
import type { PoolClient } from 'pg';

export async function workingDayGuide(client: PoolClient, calendar: BoardCalendar, points: BurndownReport['points']) {
  const guide = points.filter(({ideal}) => ideal !== null);
  const start = guide[0], stop = guide.at(-1);
  if (!start || !stop || start === stop) return points;
  const firstObserved = points.find(({remaining}) => remaining !== null);
  const lastObserved = [...points].reverse().find(({remaining}) => remaining !== null);
  const {rows} = await client.query<{at: Date; progress: number}>(`
    WITH dates AS (
      SELECT ($1::timestamptz AT TIME ZONE $3)::date AS first_day,
        ($2::timestamptz AT TIME ZONE $3)::date AS last_day
    ), bounds AS (
      SELECT board_working_time($1,$3,$4,$5) AS initial,
        board_working_time($2,$3,$4,$5) AS final
    ), positions AS (
      SELECT unnest($6::timestamptz[]) AS at
      UNION
      SELECT (first_day+d)::timestamp AT TIME ZONE $3
      FROM dates
      CROSS JOIN LATERAL generate_series(1,CASE WHEN last_day-first_day<=366 THEN last_day-first_day ELSE 0 END) d
    )
    SELECT at,
      CASE WHEN at=$1 THEN 0 WHEN at=$2 THEN 1
        WHEN final=initial THEN 0
        ELSE (board_working_time(at,$3,$4,$5)-initial)/(final-initial)
      END::float8 AS progress
    FROM positions CROSS JOIN bounds WHERE at BETWEEN $1 AND $2 ORDER BY at`,
  [start.at, stop.at, calendar.timeZone, calendar.weekdays, calendar.holidays, guide.map(({at}) => at)]);
  const adjusted = new Map(points.map(point => [point.at, point]));
  let index = 0;
  for (const {at, progress} of rows) {
    const instant = at.toISOString();
    while (points[index + 1] && points[index + 1]!.at <= instant) index++;
    const existing = adjusted.get(instant);
    const remaining = existing ? existing.remaining : firstObserved && lastObserved &&
      instant >= firstObserved.at && instant <= lastObserved.at ? points[index]!.remaining : null;
    adjusted.set(instant, {at: instant, remaining, ideal: Math.max(0, start.ideal! * (1 - progress))});
  }
  return [...adjusted.values()].sort((first, last) => first.at.localeCompare(last.at));
}

export async function workingDayBurnup(client: PoolClient, calendar: BoardCalendar,
  guide: BurnupReport['guideline'], observations: BurnupReport['points'],
) {
  const [first, last] = guide;
  if (!first || !last) return guide;
  const {at:start} = first;
  const {at:end, completed} = last;
  const instants = [start, ...observations.map(({at}) => at).filter(at => start < at && at < end), end];
  const remaining = await workingDayGuide(client, calendar, instants.map(at => ({at, remaining: null, ideal: completed})));
  return remaining.map(({at, ideal}) => ({at, completed: completed - ideal!}));
}

const day = 86_400_000;
const lastForecast = Date.parse('9999-12-31');

// The inputs are UTC representations of local calendar dates. Full working days
// in this projection have the same weight across daylight saving transitions.
export function workingDates(calendar: BoardCalendar) {
  const weekday = (date: number) => new Date(date).getUTCDay() || 7;
  const weekdays = new Set(calendar.weekdays);
  const holidays = [...new Set(calendar.holidays.map(date => Date.parse(date)))].filter(date => weekdays.has(weekday(date)));

  function between(from: number, to: number) {
    if (to <= from) return 0;
    const days = (to - from) / day;
    const weeks = Math.floor(days / 7);
    let count = weeks * weekdays.size;
    for (let at = from + weeks * 7 * day; at < to; at += day)
      if (weekdays.has(weekday(at))) count++;
    return count - holidays.filter(date => from <= date && date < to).length;
  }

  function advance(from: number, duration: number) {
    if (duration <= 0) return from;
    const maxDays = Math.floor((lastForecast - from) / day);
    if (maxDays <= 0 || between(from + day, lastForecast) < duration) return Infinity;
    let low = 1;
    let high = maxDays;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (between(from + day, from + (middle + 1) * day) < duration) low = middle + 1;
      else high = middle;
    }
    return from + low * day;
  }

  return {between, advance};
}
