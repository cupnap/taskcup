import type {QueryService} from '../query';
import {createdCalendarEvents, hasCreatedDates} from './calendar-created';
import {calendarSourceProbe, calendarSourceRows} from './calendar-source';
import {hasProjectedUpdates, projectedUpdateEvents} from './calendar-updated';
import {calendarEventGroups, calendarIssueEvents, calendarMonthLimit, calendarUtcBounds, type CalendarMonth} from './calendar-window';
import {dashboardDateColumns} from './dates';

type Prepare = Parameters<Parameters<QueryService['matchSnapshot']>[1]>[1];
type Plan = Awaited<ReturnType<Prepare>>;
type CalendarBuiltinField = keyof typeof dashboardDateColumns;
const partitionOrder = {
  due: 'i.due_date',
  resolved: 'i.resolved_at',
  created: 'i.created_at DESC NULLS LAST,i.id DESC',
  updated: undefined,
};

export function builtinCalendarScan(
  months: CalendarMonth[], plan: Plan, field: CalendarBuiltinField, projects: string, updatesReady: boolean,
) {
  const date = dashboardDateColumns[field];
  const projection = 'i.id,i.project_id,i.number,i.title,' + date + ' AS moment';
  // Due dates and resolutions seek the same project indexes for both a
  // filtered calendar and an instance calendar. Their limits merge above the seeks.
  const projectDates = (field === 'due' || field === 'resolved') && !plan.exactKeys;
  const partitioned = (plan.hasProjectFilter || projectDates) && !plan.indexedCandidates;
  const projectScope = `i.project_id=ANY(${projects}::uuid[])`;
  const projected = field === 'updated' && !plan.indexedPage && !plan.indexedCandidates && updatesReady;
  const orderedCreation = field === 'created' && !plan.indexedPage && !plan.indexedCandidates;
  const dateWindow = (month: CalendarMonth) => field === 'due' ? month.days(date) : month.times(date);
  const gateOrder = partitionOrder[field];
  const projectRows = `unnest(${projects}::uuid[]) source_project(id)`;
  const seededDate = (field === 'created' || field === 'due') && plan.matchBatchIdsSql && plan.selectBatchMatches;
  const seedCtes = seededDate ? `calendar_seed_ids AS MATERIALIZED (${plan.matchBatchIdsSql}), ` : '';
  const hasResolvedDates = (month: CalendarMonth) => `EXISTS (SELECT FROM ${projectRows} WHERE ${plan.anyVisibleRows(
    month.utcTimes(date) + ' AND i.resolved_at IS NOT NULL AND i.deleted_at IS NULL AND i.archived_at IS NULL',
    partitionOrder.resolved, 'source_project.id')})`;
  function hasDates(month: CalendarMonth) {
    if (!gateOrder) return 'true';
    // The guard only proves emptiness. Using the broader UTC range avoids
    // visiting every out-of-window timestamp at a local midnight boundary.
    const window = field === 'due' ? month.days(date) : month.utcTimes(date);
    if (orderedCreation) {
      // Check only physical emptiness. The page scan applies visibility and
      // TQL before emitting events for any of the candidate dates.
      return hasCreatedDates(month, projectRows);
    }
    if (field === 'due' && projectDates) {
      return `EXISTS (SELECT FROM ${projectRows} WHERE (SELECT i.number FROM issues i
        WHERE i.project_id=source_project.id AND i.deleted_at IS NULL AND ${window}
        ORDER BY i.due_date,i.number LIMIT 1) IS NOT NULL)`;
    }
    if (!partitioned && !projectDates) return plan.anyVisibleRows(`${projectScope} AND ${window}`,
      field === 'created' && plan.indexedCandidates ? undefined : gateOrder);
    const present = plan.anyVisibleRows(window, partitionOrder[field] ?? gateOrder, 'source_project.id');
    return `EXISTS (SELECT FROM ${projectRows} WHERE ${present})`;
  }
  // Read a small source once for all months. Thousands of unrelated dates
  // cannot outrank its own project or field index under stale statistics.
  const probeRange = field === 'resolved' ? months.map(month => '(' + dateWindow(month) + ')').join(' OR ') : 'true';
  const probeDates = plan.indexedPage ? undefined : projected ? hasProjectedUpdates(months, projects, partitioned) :
    field === 'resolved' ? months.map(hasResolvedDates).join(' OR ') :
      field === 'due' || field === 'created' ? months.map(hasDates).join(' OR ') : undefined;
  const {ctes: sourceCtes, sparse} = orderedCreation && plan.hasProjectFilter && !plan.selectIndexedSourceProbe
    ? {ctes: '', sparse: 'false'}
    : calendarSourceProbe(plan, projects, projection, probeRange, probeDates);
  function boundedEvents(month: CalendarMonth) {
    if (seededDate) {
      return calendarEventGroups(month, hasDates(month), 3, (start, end, limit) => {
        const day = field === 'due' ? date : date + '::date';
        const utcBounds = field === 'due' ? '' : calendarUtcBounds(date, start, end) + ' AND ';
        const bounded = `${projectScope} AND ${utcBounds}${day}>=${start} AND ${day}<${end}`;
        const scan = field === 'due' ? {projects, orderBy: 'i.due_date,i.number'} : undefined;
        const source = seededDate('i.id,i.project_id,i.number,i.title,' + day + ' AS day', bounded, 'calendar_seed_ids', scan);
        return `SELECT m.* FROM (${source}) m ORDER BY m.day,m.number,m.id LIMIT ${limit}`;
      });
    }
    if (projected) return projectedUpdateEvents(plan, month, projects, partitioned);
    if (orderedCreation)
      return createdCalendarEvents(month, plan, projectRows);
    if (partitioned && field === 'due') {
      return calendarEventGroups(month, hasDates(month), 1, (start, _end, limit) => {
        // A single day is an equality on the project/date index prefix.
        // The remaining index order is exactly the calendar's tie-breaker.
        const source = plan.selectSourceProbe('i.id,i.project_id,i.number,i.title,i.due_date AS day',
          `i.due_date=${start}`, 'source_project.id', 'i.number');
        return `SELECT m.* FROM ${projectRows} CROSS JOIN LATERAL
          (${source} ORDER BY i.number LIMIT ${limit}) m ORDER BY m.number,m.id LIMIT ${limit}`;
      });
    }
    const window = dateWindow(month);
    if (partitioned && field === 'resolved') {
      const source = plan.selectBoundedMatches(projection, window, 'source_project.id');
      return calendarIssueEvents('m.moment', `${projectRows} CROSS JOIN LATERAL (${source}) m`, hasResolvedDates(month));
    }
    if (partitioned) {
      const source = plan.selectBoundedMatches(projection, window, 'source_project.id', undefined, partitionOrder[field]);
      const bounded = calendarIssueEvents('m.moment', `(${source}) m`, 'true');
      return calendarIssueEvents('m.day', `${projectRows} CROSS JOIN LATERAL (${bounded}) m`, 'true');
    }
    const source = plan.selectBoundedMatches(projection, `${projectScope} AND ${window}`, undefined, undefined, gateOrder);
    // An indexed empty date window need not expand an expensive TQL seed.
    return calendarIssueEvents('m.moment', `(${source}) m`, plan.indexedCandidates ? hasDates(month) : 'true');
  }
  function events(month: CalendarMonth) {
    const bounded = boundedEvents(month);
    if (!sourceCtes) return bounded;
    const filtered = calendarIssueEvents('m.moment', `${calendarSourceRows} m`, `${sparse} AND ${month.days('m.moment::date')}`);
    return `SELECT * FROM ((${filtered}) UNION ALL
      (SELECT * FROM (${bounded}) m WHERE NOT ${sparse})) candidates ORDER BY day,number,id LIMIT ${calendarMonthLimit + 1}`;
  }
  return {ctes: seedCtes + sourceCtes, events};
}
