import {
  localizedDateTimeFormat,
  type Dashboard, type DashboardWidget, type DashboardWidgetData, type ProjectReport,
} from '@taskcup/shared';
import type {AnalyticsCell, AnalyticsChart, AnalyticsDocument, AnalyticsLanguage, AnalyticsSection} from './analytics-render';
import {analyticsText} from './analytics-messages';

type Locale = {language: AnalyticsLanguage; zone: string};
const activities: Record<string, string> = {
  title: 'title', statusId: 'status', priorityId: 'priority', assigneeId: 'assignee', authorId: 'author',
  description: 'description', typeId: 'type', labels: 'labels', resolvedAt: 'resolved', dueDate: 'dueDate',
  created: 'created', comment: 'comment',
};

function text(locale: Locale) {
  const t = (key: string) => analyticsText(locale.language, key);
  const date = localizedDateTimeFormat(locale.language, {timeZone: locale.zone, dateStyle: 'medium', timeStyle: 'short'});
  const localDay = localizedDateTimeFormat(locale.language, {timeZone: 'UTC', dateStyle: 'medium'});
  const number = new Intl.NumberFormat(locale.language);
  const hours = new Intl.NumberFormat(locale.language, {style: 'unit', unit: 'hour', unitDisplay: 'short'});
  const stamp = (value: string | Date) => {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value)) return localDay.format(new Date(value + 'T00:00:00Z'));
    const moment = new Date(value);
    return Number.isNaN(moment.getTime()) ? String(value) : date.format(moment);
  };
  const columns = (...keys: string[]) => keys.map(key => ({
    label: t(key),
    weight: ['title', 'issue', 'project'].includes(key) ? 2.6 : key === 'status' ? 1.2 : 1,
    ...(key === 'key' && {singleLine: true}),
  }));
  const dur = (seconds: number | null) => seconds === null ? null
    : hours.format(seconds / 3600);
  return {t, date: stamp, number, columns, duration: dur};
}

function cell(value: DashboardWidgetData['rows'][number][string] | Date | undefined,
  key: string, format: ReturnType<typeof text>): AnalyticsCell {
  if (value instanceof Date) return format.date(value);
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'string' && (key === 'day' || key === 'at' || key.endsWith('At') || key === 'dueDate'))
    return format.date(value);
  return value;
}

function statistics(column: string, names: Record<string, string> | undefined, t: ReturnType<typeof text>['t']) {
  return names?.[column] ?? t(column);
}

function distribution(field: string, title: string, data: Pick<DashboardWidgetData, 'rows' | 'fieldNames' | 'truncated'>,
  format: ReturnType<typeof text>, kind: 'bar' | 'pie'): AnalyticsSection {
  const {t} = format;
  const rows = data.rows.map(row => [cell(row.label, 'label', format) ?? '—', Number(row.count)] as const);
  const names = rows.map(([name]) => String(name));
  const pie = rows.length <= 8 ? rows : [
    ...rows.slice(0, 7), [t('others'), rows.slice(7).reduce((sum, [, count]) => sum + count, 0)] as const,
  ];
  const fieldLabel = statistics(field, data.fieldNames, t);
  return {
    title: title ? title + ' · ' + fieldLabel : fieldLabel,
    columns: [{label: fieldLabel, weight: 3}, {label: t('count')}],
    rows: rows.map(row => [...row]),
    chart: kind === 'pie' ? {kind, series: pie.map(([name]) => String(name)), values: pie.map(([, count]) => [count])}
      : {kind, series: [t('count')], values: rows.map(([, count]) => [count]), categories: names},
    ...(data.truncated && {note: t('partialGroups')}),
  };
}

function matrix(widget: Pick<Extract<DashboardWidget, {kind: 'matrix'}>, 'first' | 'second'>, title: string,
  data: Pick<DashboardWidgetData, 'rows' | 'fieldNames' | 'truncated'>, format: ReturnType<typeof text>): AnalyticsSection {
  const {t} = format;
  const first = statistics(widget.first, data.fieldNames, t);
  const second = statistics(widget.second, data.fieldNames, t);
  return {
    title: (title ? title + ' · ' : '') + first + ' × ' + second,
    columns: [{label: first, weight: 2.5}, {label: second, weight: 2.5}, {label: t('count')}],
    rows: data.rows.map(row => [cell(row.first, 'first', format), cell(row.second, 'second', format), Number(row.count)]),
    ...(data.truncated && {note: t('partialGroups')}),
  };
}

export function dashboardDocument(dashboard: Dashboard, widgets: DashboardWidgetData[], locale: Locale): AnalyticsDocument {
  const format = text(locale);
  const {t, columns, number} = format;
  const byId = new Map(widgets.map(widget => [widget.id, widget]));
  const describe = (widget: DashboardWidget): AnalyticsSection => {
    const data = byId.get(widget.id)!;
    const title = t(widget.kind);
    if (data.error) return {title, columns: [], rows: [], note: t('unavailable')};
    if (widget.kind === 'distribution') return distribution(widget.field, title, data, format, widget.chart);
    if (widget.kind === 'matrix') return matrix(widget, title, data, format);
    if (widget.kind === 'createdResolved') return {
      title,
      columns: columns('date', 'created', 'resolved'),
      rows: data.rows.map(row => [cell(row.day, 'day', format), Number(row.created), Number(row.resolved)]),
      chart: {kind: 'line', series: [t('created'), t('resolved')], values: data.rows.map(row => [Number(row.created), Number(row.resolved)]),
        categories: data.rows.map(row => String(cell(row.day, 'day', format) ?? ''))},
    };
    if (widget.kind === 'activity') return {
      title,
      columns: columns('key', 'title', 'actor', 'action', 'date'),
      rows: data.rows.map(row => [
        cell(row.key, 'key', format), cell(row.title, 'title', format), cell(row.actor, 'actor', format),
        t(activities[String(row.field)] ?? 'updatedAt'), cell(row.at, 'at', format),
      ]),
    };
    const names = widget.kind === 'results' ? widget.fields : ['key', 'title', 'status', 'updatedAt'];
    const note = data.total !== undefined && data.rows.length < data.total
      ? number.format(data.rows.length) + ' / ' + number.format(data.total) : undefined;
    return {title, columns: columns(...names), rows: data.rows.map(row => names.map(name => cell(row[name], name, format))), note};
  };
  const sections = dashboard.widgets.map(widget => ({...describe(widget), column: widget.column}));
  return {
    title: dashboard.name,
    subtitle: sections.length ? undefined : t('noWidgets'),
    language: locale.language,
    columns: dashboard.columns,
    sections,
  };
}

function numericChart(kind: AnalyticsChart['kind'], title: string, key: string, columns: string[], labels: AnalyticsCell[],
  values: (number | null)[][], format: ReturnType<typeof text>): AnalyticsSection {
  return {
    title,
    columns: [{label: format.t(key), weight: 1.6}, ...columns.map(label => ({label}))],
    rows: values.map((row, index) => [labels[index], ...row]),
    chart: {kind, series: columns, values, categories: labels.map(label => String(label ?? ''))},
  };
}

function worklog(report: Extract<ProjectReport, {nextCursor: string | null}>, format: ReturnType<typeof text>): AnalyticsSection[] {
  const {t, columns, duration} = format;
  const remaining = [duration(report.totals.remainingEstimate), report.totals.count];
  const issue = ({key, title}: {key: string; title: string}) => key + ' — ' + title;
  const note = report.nextCursor ? t('partialPage') : undefined;
  if (report.kind === 'timeTracking') return [
    {title: t('capacity'), columns: columns('original', 'remaining', 'spent', 'accuracy', 'completed', 'count'),
      rows: [[duration(report.totals.originalEstimate), remaining[0], duration(report.totals.timeSpent), duration(report.totals.accuracy),
        report.totals.done, remaining[1]]]},
    {title: t('issue'), columns: columns('issue', 'original', 'remaining', 'spent', 'accuracy'),
      rows: report.items.map(item => [issue(item), duration(item.originalEstimate), duration(item.remainingEstimate),
        duration(item.timeSpent), duration(item.accuracy)]), note},
  ];
  const summary = {title: t('capacity'), columns: columns('remaining', 'count'), rows: [remaining]};
  if (report.kind === 'userWorkload') return [summary, {title: t('project'), columns: columns('project', 'count', 'remaining'),
    rows: report.items.map(item => [item.key + ' — ' + item.name, item.count, duration(item.remainingEstimate)]), note}];
  return [summary, {title: t('assignees'), columns: columns('assignee', 'count', 'remaining'),
    rows: report.assignees.map(item => [item.assignee?.name ?? t('unassigned'), item.count, duration(item.remainingEstimate)])},
  {title: t('issue'), columns: columns('issue', 'assignee', 'remaining'),
    rows: report.items.map(item => [issue(item), item.assignee?.name ?? t('unassigned'), duration(item.remainingEstimate)]), note}];
}

export function reportDocument(report: ProjectReport, board: string, locale: Locale): AnalyticsDocument {
  const format = text(locale);
  const {t, date, columns, number} = format;
  const title = t(report.kind);
  let sections: AnalyticsSection[];
  switch (report.kind) {
    case 'distribution': sections = [distribution(report.field, '', report, format, 'bar')]; break;
    case 'matrix': sections = [matrix(report, '', report, format)]; break;
    case 'burndown':
      sections = [numericChart('line', t(report.unit === 'issues' ? 'count' : 'points'), 'date',
        [t('actual'), t('ideal')], report.points.map(row => date(row.at)), report.points.map(row => [row.remaining, row.ideal]), format)];
      break;
    case 'velocity':
      sections = [numericChart('bar', t('points'), 'sprint', [t('committed'), t('completed')], report.points.map(row => row.name),
        report.points.map(row => [row.committed, row.completed]), format)];
      break;
    case 'flow': {
      // Keep historical boards with many columns readable by splitting the table horizontally.
      sections = [];
      for (let offset = 0; offset < report.columns.length; offset += 8) {
        sections.push(numericChart(offset ? 'line' : 'stack', t('count'), 'date',
          report.columns.slice(offset, offset + 8).map(row => row.name), report.points.map(row => date(row.day)),
          report.points.map(row => row.counts.slice(offset, offset + 8)), format));
      }
      if (!sections.length) sections.push({title: t('count'), columns: [], rows: []});
      break;
    }
    case 'control':
      sections = [
        {title: t('capacity'), columns: columns('average', 'median', 'deviation', 'count'),
          rows: [[report.average, report.median, report.deviation, report.total]]},
        {title: t('sample') + ' · ' + number.format(report.points.length) + ' / ' + number.format(report.total),
          columns: columns('issue', 'date', 'duration', 'average', 'deviation'),
          rows: report.points.map(row => [row.key + ' — ' + row.title, date(row.at), row.days, row.average, row.deviation]),
          chart: {kind: 'line', series: [t('duration'), t('average')], values: report.points.map(row => [row.days, row.average]),
            categories: report.points.map(row => date(row.at))}},
      ];
      break;
    case 'sprint':
      sections = [
        {title: t('capacity'), columns: columns('committed', 'completed', 'incomplete', 'removed'),
          rows: [[report.totals.committed, report.totals.completed, report.totals.incomplete, report.totals.removed]]},
        ...(['completed', 'incomplete', 'removed'] as const).map(kind => ({
          title: t(kind),
          columns: columns('issue', 'startPoints', 'points', 'added', ...(kind === 'removed' ? ['outcome'] : [])),
          rows: (kind === 'completed' ? report.done : report[kind]).map(item => [
            item.key + ' — ' + item.title, item.initialPoints, item.points, t(item.added ? 'yes' : 'no'),
            ...('outcome' in item && typeof item.outcome === 'string' ? [t(item.outcome)] : []),
          ]),
        })),
      ];
      break;
    case 'createdResolved': case 'averageAge': case 'recentlyCreated': case 'resolutionTime': case 'timeSince': {
      const series = report.kind === 'createdResolved' ? ['created', 'resolved', ...(report.points.some(row => row.unresolved != null) ? ['unresolved'] : [])]
        : report.kind === 'averageAge' || report.kind === 'resolutionTime' ? ['averageDays'] : ['count'];
      const value = (row: typeof report.points[number], key: string) => key === 'averageDays' ? row.averageDays
        : key === 'unresolved' ? row.unresolved ?? null : key === 'created' ? row.created : key === 'resolved' ? row.resolved : row.count;
      sections = [numericChart('line', t(report.kind), 'date', series.map(key => t(key)), report.points.map(row => date(row.day)),
        report.points.map(row => series.map(key => value(row, key))), format)];
      break;
    }
    case 'burnup':
      sections = [numericChart('line', t(report.unit === 'issues' ? 'count' : 'points'), 'date', [t('scope'), t('completed')],
        report.points.map(row => date(row.at)), report.points.map(row => [row.scope, row.completed]), format)];
      break;
    case 'groupBy':
      sections = [{title: t('groupBy'), columns: columns('group', 'total', 'completed'),
        rows: report.groups.map(group => [group.value === null ? t('none') : report.fieldNames[group.value] ?? group.value,
          group.total, group.completed]), ...(report.truncated && {note: t('partialGroups')})}];
      break;
    case 'epicReport': case 'epicBurndown': case 'releaseBurndown': case 'versionReport':
      sections = [
        {title: report.name, columns: columns('scope', 'completed', 'remaining', 'unestimated', 'forecast'),
          rows: [[report.totals.scope, report.totals.completed, report.totals.remaining, report.totals.unestimated,
            report.forecast.date ? date(report.forecast.date) : null]]},
        numericChart('line', t(report.unit === 'issues' ? 'count' : 'points'), 'date', [t('scope'), t('completed'), t('remaining')],
          report.points.map(row => row.name ?? date(row.at)), report.points.map(row => [row.scope, row.completed, row.remaining]), format),
        {title: t('issue'), columns: columns('issue', 'points', 'completed'),
          rows: report.issues.map(item => [item.key + ' — ' + item.title, item.points, t(item.completed ? 'yes' : 'no')])},
      ];
      break;
    default: sections = worklog(report, format);
  }
  return {title, subtitle: board, language: locale.language, sections};
}
