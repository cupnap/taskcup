import type {QueryService} from '../query';
import {calendarEventGroups, calendarLocalDayTimes, type CalendarMonth} from './calendar-window';

type Prepare = Parameters<Parameters<QueryService['matchSnapshot']>[1]>[1];
type Plan = Pick<Awaited<ReturnType<Prepare>>, 'selectOrderedProjectMatches'>;

const utcDay = (timestamp: string) => `(${timestamp} AT TIME ZONE 'UTC')::date`;
const bucket = utcDay('i.created_at');
const activeIssue = 'i.deleted_at IS NULL AND i.archived_at IS NULL';

function nextBucket(month: CalendarMonth, project: string, start: string) {
  return `SELECT ${bucket} AS day FROM issues i WHERE i.project_id=${project} AND ${activeIssue}
    AND ${bucket}>=${start} AND ${bucket}<${month.end}+1
    ORDER BY ${bucket},i.number LIMIT 1`;
}

export function hasCreatedDates(month: CalendarMonth, projectRows: string) {
  return `EXISTS (SELECT FROM ${projectRows}
    WHERE (${nextBucket(month, 'source_project.id', month.start + '-1')}) IS NOT NULL)`;
}

export function createdCalendarEvents(month: CalendarMonth, plan: Plan, projectRows: string) {
  // Reuse the grant sets across seeks, including on days with overlapping UTC ranges.
  const permissionProjects = 'ARRAY(SELECT DISTINCT project_id FROM calendar_created_buckets)';
  const events = calendarEventGroups(month, 'EXISTS (SELECT FROM calendar_created_buckets)', 1, (day, _end, limit) => {
    const {lower, upper} = calendarLocalDayTimes(day);
    // Stay on the UTC-date index even for a single day. Its next key is the
    // issue number, which is unique within each project.
    const window = `${activeIssue} AND ${bucket}>=b.utc_day AND ${bucket}<b.utc_day+1
      AND i.created_at>=${lower} AND i.created_at<${upper} AND i.created_at::date=${day}`;
    const order = bucket + ',i.number';
    const source = plan.selectOrderedProjectMatches('i.id,i.project_id,i.number,i.title,' + day + ' AS day',
      window, 'b.project_id', permissionProjects);
    return `SELECT m.* FROM calendar_created_buckets b CROSS JOIN LATERAL
      (${source} ORDER BY ${order} LIMIT ${limit}) m
      WHERE b.utc_day BETWEEN ${utcDay(lower)} AND ${utcDay(`(${upper}-interval '1 microsecond')`)}
      ORDER BY m.number,m.id LIMIT ${limit}`;
  });

  // One initial seek per project and one per occupied UTC date. Only the
  // ordered page scan applies visibility and TQL and emits calendar entries.
  return `WITH RECURSIVE calendar_created_buckets(project_id,utc_day) AS (
    SELECT source_project.id,first_bucket.day FROM ${projectRows} CROSS JOIN LATERAL
      (${nextBucket(month, 'source_project.id', month.start + '-1')}) first_bucket
    UNION ALL
    SELECT previous.project_id,next_bucket.day FROM calendar_created_buckets previous CROSS JOIN LATERAL
      (${nextBucket(month, 'previous.project_id', 'previous.utc_day+1')}) next_bucket
  )
  SELECT * FROM (${events}) picked`;
}
