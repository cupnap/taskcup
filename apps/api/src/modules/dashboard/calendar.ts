import type { DashboardWidget, DashboardWidgetData } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import type { QueryService } from '../query';
import { validateAnalyticalGadget } from './analytical-gadgets';
import { builtinCalendarScan } from './calendar-builtin';
import { calendarCustomScan } from './calendar-custom';
import { calendarMonth, calendarMonthLimit } from './calendar-window';
import { allowedDateTypes, dashboardDateColumns, dashboardDateFieldId } from './dates';
import {preferDashboardHeap} from './scan-policy';

type Prepare = Parameters<Parameters<QueryService['matchSnapshot']>[1]>[1];
type Plan = Awaited<ReturnType<Prepare>>;
type CalendarWidget = Extract<DashboardWidget, {kind: 'calendar'}>;
type CalendarRow = DashboardWidgetData['rows'][number] & {position: number; day: string; kind: 'issue' | 'version'};
type GadgetResult = Pick<DashboardWidgetData, 'rows' | 'projectIds' | 'truncated'>;

async function calendarReadContext(client: PoolClient, month: string | undefined, updated: boolean) {
  if (month && !updated) return {months: [month + '-01'], updatesReady: false};
  const months = month ? 'ARRAY[$1::text]' : `ARRAY(
    SELECT (date_trunc('month',current_date)+offset_number*interval '1 month')::date::text
    FROM generate_series(-1,1) offset_number ORDER BY offset_number)`;
  // Check in this database snapshot. PostgreSQL can lose the derived rows
  // after process-local backfill readiness has already been observed.
  const ready = updated ? 'EXISTS (SELECT FROM dashboard_calendar_projection_ready WHERE complete)' : 'FALSE';
  const {rows: [context]} = await client.query<{months: string[]; updatesReady: boolean}>(
    `SELECT ${months} AS months,${ready} AS "updatesReady"`, month ? [month + '-01'] : []);
  return context!;
}

export async function calendarGadget(
  client: PoolClient, widget: CalendarWidget, plan: Plan, projectIds: string[], issueProjectIds: string[], month?: string,
): Promise<GadgetResult> {
  const fieldKind = await validateAnalyticalGadget(client, widget, projectIds);
  const {months, updatesReady} = await calendarReadContext(client, month, widget.dateField === 'updated');
  const values: unknown[] = [...plan.values];
  const bind = (value: unknown) => '$' + values.push(value);
  const field = dashboardDateFieldId(widget);
  const fieldId = field && bind(field);
  const issueProjects = bind(issueProjectIds);
  const projects = fieldId || widget.includeVersions !== false ? bind(projectIds) : undefined;
  const allowed = fieldId ? 'allowed_types AS MATERIALIZED (' + allowedDateTypes(fieldId, projects!) + '), ' : '';
  const windows = months.map(start => calendarMonth(bind(start) + '::date'));
  const scan = fieldId ? calendarCustomScan(windows, plan, fieldId, fieldKind === 'date', issueProjects)
    : builtinCalendarScan(windows, plan, (widget.dateField ?? 'due') as keyof typeof dashboardDateColumns, issueProjects, updatesReady);
  const events = windows.map(window => {
    const issues = scan.events(window);
    const entries = widget.includeVersions === false ? issues : `(${issues}) UNION ALL (
        SELECT 'version' AS kind,v.id,v.project_id,v.release_date AS day,0 AS number,v.name AS title
        FROM release_versions v WHERE v.project_id=ANY(${projects}::uuid[]) AND NOT v.archived AND ${window.days('v.release_date')}
        ORDER BY v.release_date,v.id LIMIT ${calendarMonthLimit + 1})
      ORDER BY day,kind,number,id LIMIT ${calendarMonthLimit + 1}`;
    return `SELECT ${window.start} AS start,ordered.* FROM (${entries}) ordered`;
  }).join(' UNION ALL ');
  const exactSource = plan.indexedPage && plan.selectIndexedSourceProbe;
  const orderedCreation = !fieldId && widget.dateField === 'created' && !plan.indexedPage && !plan.indexedCandidates;
  if (orderedCreation) {
    // Stale statistics after a bulk load can make a scan and sort of the
    // whole project look cheaper than an ordered creation-date seek.
    await client.query('SET LOCAL enable_sort=off');
  }
  if (!fieldId && !exactSource && widget.dateField !== 'updated' && (!plan.hasProjectFilter || plan.indexedCandidates)) {
    if (widget.dateField === 'created' && plan.indexedCandidates) await preferDashboardHeap(client, plan);
    await client.query('SET LOCAL enable_seqscan=off');
  }
  const {rows} = await client.query<CalendarRow>(
    `WITH ${allowed}${scan.ctes}events AS (${events})
     SELECT e.kind,e.id,e.project_id AS "projectId",e.title,
       CASE WHEN e.kind='issue' THEN p.key||'-'||e.number END AS key,e.day::text,
       (row_number() OVER (PARTITION BY e.start ORDER BY e.day,e.kind,e.number,e.id))::int AS position
     FROM events e JOIN projects p ON p.id=e.project_id
     ORDER BY e.day,e.kind,e.number,e.id`,
    values,
  );
  if (orderedCreation) await client.query('SET LOCAL enable_sort=DEFAULT');
  return {
    rows: rows.filter(({position}) => position <= calendarMonthLimit).map(({position: _position, ...row}) => row),
    projectIds,
    truncated: rows.some(({position}) => position > calendarMonthLimit),
  };
}
