import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type {
  CalendarReport, CalendarReportKind, ControlReport, GroupByReport, ProjectReport, ScopeReport, SprintReport, StatReport, WorklogReport,
} from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { Loading, Notice } from '../../ui/components';
import { usePages } from '../../ui/hooks';
import { useBoardEstimateMode } from '../boards/board-estimation';
import { issuePage } from '../issues/api';
import { Distribution, Matrix } from '../dashboard/WidgetData';
import { statisticsFieldLabel } from '../dashboard/StatisticsField';
import { Chart, type ChartRow, type ChartSeries } from './Chart';
import { reportDateFormat } from './dates';

type ClassicReport = Exclude<ProjectReport, WorklogReport>;
type Column = { title: string; number?: boolean };
type Text = ReturnType<typeof useText>;
type Metric = ReturnType<typeof useBoardEstimateMode>;
type Plot = {
  x: string; y: string; series: ChartSeries[]; rows: ChartRow[]; columns: Column[];
  table: { key: string; cells: ReactNode[] }[]; whole: boolean; stackedBars?: boolean; bandLabel?: string;
  releaseMarkers?: CalendarReport['releaseMarkers'];
};
type BoardPlot = Exclude<ClassicReport, SprintReport | StatReport | CalendarReport | ScopeReport | GroupByReport>;

function dataPlot(
  x: string, y: string, series: ChartSeries[],
  points: { key: string; position: number; short: string; label: string; values: (number | null)[] }[],
  { t, number }: Text, whole: boolean, metric?: Metric, timeEstimate = false,
): Plot {
  return {
    x, y, whole, series,
    rows: points.map(({position, short, values}) => ({
      position, label: short, values: timeEstimate ? values.map(value => value === null ? null : value / 3600) : values,
    })),
    columns: [{title: x}, ...series.map(({label}) => ({title: label, number: true}))],
    table: points.map(({key, label, values}) => ({
      key, cells: [label, ...values.map(value => value === null ? t('report.noObservation') : (metric?.format ?? number)(value))],
    })),
  };
}

const calendarSeries: Record<CalendarReportKind, {fields: MessageKey[]; measures: (point: CalendarReport['points'][number]) => (number | null)[]}> = {
  createdResolved: {fields: ['report.created', 'report.resolved'], measures: p => [p.created, p.resolved]},
  recentlyCreated: {fields: ['report.resolved', 'report.unresolved'], measures: p => [p.resolved, p.created - p.resolved]},
  averageAge: {fields: ['report.averageAgeDays'], measures: p => [p.averageDays]},
  resolutionTime: {fields: ['report.averageResolutionDays'], measures: p => [p.averageDays]},
  timeSince: {fields: ['report.issues'], measures: p => [p.count]},
};

function calendarPlot(report: CalendarReport, text: Text, zone: string): Plot {
  const {t, locale, number} = text;
  const date = reportDateFormat(locale, zone, text.regionalFormats);
  const {fields, measures: baseMeasures} = calendarSeries[report.kind];
  const measures = (point: CalendarReport['points'][number]) =>
    point.unresolved === undefined ? baseMeasures(point) : [...baseMeasures(point), point.unresolved];
  const duration = report.kind === 'averageAge' || report.kind === 'resolutionTime';
  const series = fields.map(label => ({
    label: t(label), mark: report.kind === 'createdResolved' ? 'line' as const : 'bar' as const,
  }));
  const trend = report.points.some(point => point.unresolved !== undefined);
  if (trend) series.push({label: t('report.unresolved'), mark: 'line'});
  const active = !!report.releaseMarkers?.length ||
    report.points.some(p => duration ? p.averageDays !== null : measures(p).some(value => value));
  const plot = dataPlot(t('report.date'), t(duration ? 'report.daysAxis' : 'report.issues'), series, active
    ? report.points.map((point, position) => ({
      key: point.day, position: report.kind === 'createdResolved' ? Date.parse(point.day) : position,
      short: date.shortDay(point.day), label: date.day(point.day), values: measures(point),
    })) : [], text, !duration);
  if (duration) {
    plot.columns.push({title: t('report.observations'), number: true});
    plot.table.forEach((row, index) => row.cells.push(number(report.points[index]!.count)));
  }
  return {...plot, stackedBars: report.kind === 'recentlyCreated', releaseMarkers: report.releaseMarkers};
}

function scopePlot(report: ScopeReport, text: Text, zone: string, metric: Metric): Plot {
  const { t, locale } = text;
  const date = reportDateFormat(locale, report.timeZone ?? zone, text.regionalFormats);
  const sprints = report.kind === 'epicBurndown' || report.kind === 'releaseBurndown';
  const series: ChartSeries[] = sprints
    ? [{label: t('report.actual'), mark: 'bar'}, {label: t('report.completed'), mark: 'bar'}]
    : [{label: t('report.scope'), mark: 'step'}, {label: t('report.completed'), mark: 'step'}];
  const isTime = report.estimation === 'originalEstimate';
  const plot = dataPlot(t(sprints ? 'report.sprintFilter' : 'report.date'), isTime ? t('report.estimatedHours') : metric.label, series,
    report.points.map((point, index) => ({
      key: point.sprintId ?? point.at, position: sprints ? index : Date.parse(point.at),
      short: point.name ?? date.shortTimestamp(point.at), label: point.name ?? date.timestamp(point.at),
      values: sprints ? [point.remaining, point.completed] : [point.scope, point.completed],
    })), text, report.estimation === 'issueCount', metric, isTime);
  plot.columns.push({title: t('report.scopeChange'), number: true});
  plot.table.forEach((row, index) => {
    const change = report.points[index]!.added;
    const estimate = metric.format(Math.abs(change));
    row.cells.push(change > 0 ? '+' + estimate : change < 0 ? '−' + estimate : estimate);
  });
  return plot;
}


function Table({ columns, rows, labelledBy }: { columns: Column[]; rows: { key: string; cells: ReactNode[] }[]; labelledBy: string }) {
  const { t } = useText();
  const [visible, setVisible] = useState(100);
  return (
    <>
      <div className="report-table" role="region" aria-labelledby={labelledBy} tabIndex={0}>
        <table aria-labelledby={labelledBy}>
          <thead>
            <tr>{columns.map((column, index) => <th key={index} scope="col" data-number={column.number}>{column.title}</th>)}</tr>
          </thead>
          <tbody>
            {rows.slice(0, visible).map(({ key, cells }) => (
              <tr key={key}>
                {cells.map((cell, index) => <td key={index} data-number={columns[index]?.number}>{cell}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > visible && <div className="report-table-more">
        <button type="button" className="btn" onClick={() => setVisible(value => value + 100)}>
          {t('workspace.more')}
        </button>
      </div>}
    </>
  );
}

function SprintGroup({ label, rows, total, metric, removed = false }: {
  label: string; total: number; metric: ReturnType<typeof useBoardEstimateMode>; rows: SprintReport['done'] | SprintReport['removed']; removed?: boolean;
}) {
  const titleId = useId();
  const { t, number } = useText();
  const columns: Column[] = [{ title: t('report.issue') }, { title: metric.label, number: true }];
  if (removed) columns.push({ title: t('report.outcome') });
  const estimate = (points: number | null) => points === null ? t('report.noEstimate') : metric.format(points);
  return (
    <section className="report-group">
      <header>
        <h3 id={titleId}>{label} <span>{number(rows.length)}</span></h3>
        <strong>{metric.format(total)}</strong>
      </header>
      {rows.length ? (
        <Table columns={columns} labelledBy={titleId} rows={rows.map(issue => {
          const outcome = 'outcome' in issue ? issue.outcome : undefined;
          const cells: ReactNode[] = [
            <div className="report-issue">
              {outcome === 'deleted' ? <code dir="ltr">{issue.key}</code> : <Link to={issuePage(issue.key)} dir="ltr">{issue.key}</Link>}
              <span>{issue.title}</span>
              {issue.added && <span className="report-scope-badge">{t('report.added')}</span>}
            </div>,
            issue.subtask ? t('report.noObservation') : issue.initialPoints === issue.points ? estimate(issue.points)
              : t('report.estimateChange',{before:estimate(issue.initialPoints),after:estimate(issue.points)}),
          ];
          if (outcome) cells.push(t(`report.exit.${outcome}`));
          return { key: issue.id, cells };
        })} />
      ) : <p className="report-group-empty">{t('report.emptyGroup')}</p>}
    </section>
  );
}

function SprintContent({ report, metric }: { report: SprintReport; metric: ReturnType<typeof useBoardEstimateMode> }) {
  const { t } = useText();
  const {totals} = report;
  return (
    <>
      <dl className="report-totals">
        <div><dt>{t('report.committed')}</dt><dd>{metric.formatSummary(totals.committed)}</dd></div>
        <div><dt>{t('report.completed')}</dt><dd>{metric.formatSummary(totals.completed)}</dd></div>
      </dl>
      <div className="report-groups">
        <SprintGroup label={t('report.completed')} rows={report.done} total={totals.completed} metric={metric} />
        <SprintGroup label={t('report.incomplete')} rows={report.incomplete} total={totals.incomplete} metric={metric} />
        <SprintGroup label={t('report.removed')} rows={report.removed} total={totals.removed} metric={metric} removed />
      </div>
    </>
  );
}

type Group = GroupByReport['groups'][number];
type GroupIssuePath = (value: string | null) => string | null;

function GroupIssues({group, groupPath, revision}: {group: Group; groupPath: string | null; revision: number}) {
  const { t } = useText();
  const [open, setOpen] = useState(false);
  const result = usePages<Group['issues'][number]>(open ? groupPath : null, revision);
  const list = (issues: Group['issues']) => issues.length > 0 && <ul>{issues.map(issue =>
    <li key={issue.id} className="report-issue">
      <Link to={issuePage(issue.key)} dir="ltr">{issue.key}</Link>
      <span>{issue.title}</span>
    </li>,
  )}</ul>;
  return <>
    {!open && list(group.issues)}
    {groupPath && group.total > group.issues.length && <details className="report-group-expand"
      onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>{t(open ? 'report.groupCollapse' : 'report.groupExpand')}</summary>
      <Notice error={result.error} />
      {!result.loaded && !result.error && <Loading />}
      {list(result.items)}
      {result.loaded && <p className="report-sample" role="status">
        {t('report.sampleCount', {count: result.items.length, total: group.total})}
      </p>}
      {result.hasMore && <button type="button" className="text-btn" onClick={result.more} disabled={result.busy}>
        {t('workspace.more')}
      </button>}
    </details>}
  </>;
}

function GroupByContent({report, groupIssuePath, revision}: {
  report: GroupByReport; groupIssuePath?: GroupIssuePath; revision: number;
}) {
  const {t, locale, number} = useText();
  const percent = new Intl.NumberFormat(locale, {style: 'percent', maximumFractionDigits: 1});
  if (!report.groups.length) return <p className="report-empty">{t('report.emptyFiltered')}</p>;
  return <>
    <div className="report-stat-groups">
      {report.groups.map(group => {
        const {value, total, completed} = group;
        const label = value ?? t('dashboard.blank');
        return <article className="report-stat-group" key={value === null ? 'none' : 'value:' + value} aria-label={label}>
          <h3>{label}</h3>
          <dl className="report-totals">
            <div><dt>{t('report.total')}</dt><dd>{number(total)}</dd></div>
            <div><dt>{t('report.completed')}</dt><dd>{number(completed)}</dd></div>
            <div><dt>{t('report.progress')}</dt><dd className="report-group-progress">
              <progress value={completed} max={Math.max(1, total)} aria-label={t('report.groupProgress', {group: label})} />
              {percent.format(total ? completed / total : 0)}
            </dd></div>
          </dl>
          <GroupIssues group={group} groupPath={groupIssuePath?.(value) ?? null} revision={revision} />
        </article>;
      })}
    </div>
    {report.truncated && <p className="report-sample">{t('dashboard.truncated')}</p>}
  </>;
}

function ScopeSummary({report, timeZone, metric}: {report: ScopeReport; timeZone: string; metric: Metric}) {
  const {t, locale, number, regionalFormats} = useText();
  const date = reportDateFormat(locale, timeZone, regionalFormats);
  const {totals, forecast} = report;
  const headline = [
    {label: t('report.scope'), value: metric.format(totals.scope)},
    {label: t('report.completed'), value: metric.format(totals.completed)},
    {label: t('report.actual'), value: metric.format(totals.remaining)},
    {label: t('report.noEstimate'), value: number(totals.unestimated)},
  ];
  if (forecast.sprints !== null)
    headline.push({label: t('report.forecastSprints'), value: number(forecast.sprints)});
  const dates = [
    [forecast.date, 'report.forecastDate'], [forecast.optimisticDate, 'report.forecastOptimistic'],
    [forecast.pessimisticDate, 'report.forecastPessimistic'], [report.plannedStart, 'report.plannedStart'],
    [report.plannedEnd, 'report.plannedEnd'],
  ] as const;
  for (const [value, label] of dates) {
    if (value) headline.push({label: t(label), value: date.day(value)});
  }
  return <div className="report-scope-summary">
    <div>
      <strong>{report.name}</strong>
      <span className="muted">{metric.label}</span>
    </div>
    <dl className="report-totals">
      {headline.map(({label, value}) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>
    {report.kind !== 'epicReport' && totals.remaining > 0 && forecast.date === null && forecast.sprints === null &&
      <p className="report-sample">{t('report.noForecast')}</p>}
  </div>;
}

function ScopeIssues({report}: {report: ScopeReport}) {
  const {t} = useText();
  const metric = useBoardEstimateMode(report.estimation === 'issueCount' ? undefined : report.estimation);
  const id = useId();
  return <section className="report-scope-issues" aria-labelledby={id}>
    <h3 id={id}>{t('report.scopeIssues')}</h3>
    {report.issues.length ? <Table labelledBy={id}
      columns={[{title: t('report.issue')}, {title: t('issues.field.status')}, {title: metric.label, number: true}]}
      rows={report.issues.map(issue => ({
        key: issue.id, cells: [
          <div className="report-issue">
            <Link to={issuePage(issue.key)} dir="ltr">{issue.key}</Link>
            <span>{issue.title}</span>
          </div>,
          t(issue.completed ? 'report.completed' : 'report.incomplete'),
          issue.points === null ? t('report.noEstimate') : metric.format(issue.points),
        ],
      }))} /> : <p className="report-empty">{t('report.emptyGroup')}</p>}
    {report.truncated && <p className="report-sample">{t('dashboard.truncated')}</p>}
  </section>;
}

function analyticsPlot(report: Exclude<ClassicReport, SprintReport | StatReport | GroupByReport>, text: Text, zone: string, metric: ReturnType<typeof useBoardEstimateMode>) {
  if ('interval' in report) return calendarPlot(report, text, zone);
  if ('forecast' in report) return scopePlot(report, text, zone, metric);
  return reportPlot(report, text, zone, metric);
}

function reportPlot(report: BoardPlot, text: Text, zone: string, metric: ReturnType<typeof useBoardEstimateMode>): Plot {
  const { t, locale, number } = text;
  const date = reportDateFormat(locale, 'timeZone' in report && report.timeZone ? report.timeZone : zone, text.regionalFormats);
  const timeEstimate = 'estimation' in report && report.estimation === 'originalEstimate';
  const estimated = (value: number | null) => value !== null && timeEstimate ? value / 3600 : value;
  const formattedEstimate = (value: number | null) => value === null ? t('report.noObservation') : metric.format(value);
  const estimateLabel = timeEstimate ? t('report.estimatedHours') : metric.label;
  let series: ChartSeries[];
  let rows: ChartRow[];
  let columns: Column[];
  let table: { key: string; cells: ReactNode[] }[];
  let bandLabel: string | undefined;
  let x: string;
  let y: string;
  if (report.kind === 'burndown') {
    series = [
      { label: t('report.actual'), mark: 'step' },
      { label: t('report.ideal'), mark: 'dashed' },
    ];
    x = t('report.date');
    y = report.unit === 'issues' ? t('report.issues') : estimateLabel;
    rows = report.points.map(point => ({
      position: Date.parse(point.at), label: date.shortTimestamp(point.at), values: [estimated(point.remaining), estimated(point.ideal)],
    }));
    columns = [{ title: x }, ...series.map(({ label }) => ({ title: label, number: true }))];
    table = report.points.map(point => ({
      key: point.at, cells: [date.timestamp(point.at), formattedEstimate(point.remaining), formattedEstimate(point.ideal)],
    }));
  } else if (report.kind === 'burnup') {
    const observations = new Map(report.points.map(point => [point.at, point]));
    const [guideStart, guideEnd] = report.guideline;
    const startAt = guideStart ? Date.parse(guideStart.at) : 0;
    const endAt = guideEnd ? Date.parse(guideEnd.at) : 0;
    const showGuide = guideStart && guideEnd && endAt > startAt;
    const series: ChartSeries[] = [
      {label: t('report.scope'), mark: 'step', endpoint: true}, {label: t('report.completed'), mark: 'step', endpoint: true},
    ];
    if (showGuide) series.push({label: t('report.ideal'), mark: 'dashed'});
    const dates = [...new Set([...observations.keys(), ...report.guideline.map(point => point.at)])].sort();
    const lastObservation = report.points.at(-1)?.at;
    let latest: typeof report.points[number] | undefined;
    let guideIndex = 0;
    return dataPlot(t('report.date'), estimateLabel, series, dates.map(at => {
      const position = Date.parse(at);
      latest = observations.get(at) ?? latest;
      const point = lastObservation && at <= lastObservation ? latest : undefined;
      const values = [point?.scope ?? null, point?.completed ?? null];
      if (showGuide) {
        while (report.guideline[guideIndex+1] && report.guideline[guideIndex+1]!.at <= at) guideIndex++;
        const before = report.guideline[guideIndex]!;
        const next = report.guideline[guideIndex+1];
        values.push(position < startAt || position > endAt ? null : before.at === at || !next ? before.completed
          : before.completed + (next.completed-before.completed) * (position-Date.parse(before.at)) / (Date.parse(next.at)-Date.parse(before.at)));
      }
      return {key: at, position, short: date.shortTimestamp(at), label: date.timestamp(at), values};
    }), text, report.estimation === 'issueCount', metric, timeEstimate);
  } else if (report.kind === 'velocity') {
    series = [
      { label: t('report.committed'), mark: 'bar' },
      { label: t('report.completed'), mark: 'bar' },
    ];
    x = t('report.sprintFilter');
    y = estimateLabel;
    rows = report.points.map((point, index) => ({
      position: index, label: point.name, values: [estimated(point.committed), estimated(point.completed)],
    }));
    columns = [{ title: x }, ...series.map(({ label }) => ({ title: label, number: true }))];
    table = report.points.map(point => ({
      key: point.sprintId, cells: [point.name, metric.format(point.committed), metric.format(point.completed)],
    }));
  } else if (report.kind === 'flow') {
    series = report.columns.map(({ name }) => ({ label: name, mark: 'area' }));
    x = t('report.date');
    y = t('report.issues');
    rows = report.points.map((point, index) => ({ position: index, label: date.shortDay(point.day), values: point.counts }));
    columns = [{ title: x }, ...series.map(({ label }) => ({ title: label, number: true }))];
    table = report.points.map(point => ({ key: point.day, cells: [date.day(point.day), ...point.counts.map(number)] }));
  } else {
    const control: ControlReport = report;
    series = [
      { label: t('report.duration'), mark: 'point' },
      { label: t('report.average'), mark: 'line' },
    ];
    bandLabel = t('report.deviation');
    x = t('report.completedDate');
    y = t('report.daysAxis');
    rows = control.points.map(point => ({
      position: Date.parse(point.at), label: date.shortTimestamp(point.at), values: [point.days, point.average],
      band: [Math.max(0, point.average - point.deviation), point.average + point.deviation],
    }));
    columns = [
      { title: t('report.issue') }, { title: x },
      ...series.map(({ label }) => ({ title: label, number: true })), { title: bandLabel, number: true },
    ];
    table = control.points.map((point, index) => ({
      key: point.id + ':' + index,
      cells: [
        <div className="report-issue">
          <Link to={issuePage(point.key)} dir="ltr">{point.key}</Link>
          <span>{point.title}</span>
        </div>,
        date.timestamp(point.at), number(point.days), number(point.average), number(point.deviation),
      ],
    }));
  }
  const whole = report.kind === 'flow' || ('estimation' in report && report.estimation === 'issueCount');
  return { x, y, series, rows, columns, table, whole, bandLabel };
}

export function ReportContent({report, timeZone, tableView, onView, groupIssuePath, reportRevision = 0}: {
  report: ClassicReport; timeZone: string; tableView: boolean; onView: (table: boolean) => void;
  groupIssuePath?: GroupIssuePath; reportRevision?: number;
}) {
  const titleId = useId();
  const text = useText();
  const { t, number } = text;
  const title = t(`report.${report.kind}`);
  const metric = useBoardEstimateMode('estimation' in report ? report.estimation : undefined);
  const statistics = report.kind === 'distribution' || report.kind === 'matrix' ? report : null;
  const plot = report.kind === 'sprint' || report.kind === 'distribution' || report.kind === 'matrix' || report.kind === 'groupBy'
    ? null : analyticsPlot(report, text, timeZone, metric);
  const scope = 'forecast' in report ? report : null;
  const hasPlot = !!plot?.rows.length && !!plot.series.length;
  const markerDate = plot?.releaseMarkers?.length ? reportDateFormat(text.locale, timeZone, text.regionalFormats).day : null;
  return (
    <section className="report-surface" aria-labelledby={titleId} data-report-kind={report.kind}>
      <header className="report-surface-header">
        <h2 id={titleId}>{title}</h2>
        {(hasPlot || report.kind === 'distribution' && report.rows.length > 0) && (
          <div className="report-view" role="group" aria-label={t('report.view')}>
            <button type="button" aria-pressed={!tableView} onClick={() => onView(false)}>{t('report.chart')}</button>
            <button type="button" aria-pressed={tableView} onClick={() => onView(true)}>{t('report.table')}</button>
          </div>
        )}
      </header>
      {report.kind === 'control' && report.average !== null && report.median !== null && report.deviation !== null && (
        <>
          <dl className="report-totals">
            <div><dt>{t('report.periodAverage')}</dt><dd>{number(report.average)}</dd></div>
            <div><dt>{t('report.periodMedian')}</dt><dd>{number(report.median)}</dd></div>
            <div><dt>{t('report.periodDeviation')}</dt><dd>{number(report.deviation)}</dd></div>
          </dl>
          <p className="report-sample">{t('report.sampleCount',{count:report.points.length,total:report.total})}</p>
        </>
      )}
      {report.kind === 'sprint' && <SprintContent report={report} metric={metric} />}
      {report.kind === 'groupBy' && <GroupByContent report={report} groupIssuePath={groupIssuePath} revision={reportRevision} />}
      {scope && <ScopeSummary report={scope} timeZone={timeZone} metric={metric} />}
      {statistics && (statistics.rows.length ? <>
        {statistics.kind === 'distribution'
          ? <Distribution widget={{field: statistics.field, chart: 'bar'}} rows={statistics.rows} table={tableView} fieldNames={statistics.fieldNames} />
          : <>
            <p className="muted">{[statistics.first, statistics.second]
              .map(field => statisticsFieldLabel(t, field, statistics.fieldNames)).join(' × ')}</p>
            <Matrix widget={statistics} data={statistics} />
          </>}
        {statistics.truncated && <p className="muted">{t('dashboard.truncated')}</p>}
      </> : <p className="report-empty">{t('report.empty')}</p>)}
      {plot && (hasPlot
        ? tableView
          ? <Table columns={plot.columns} rows={plot.table} labelledBy={titleId} />
          : <Chart title={title} x={plot.x} y={plot.y} series={plot.series} rows={plot.rows} whole={plot.whole}
            bandLabel={plot.bandLabel} stackedBars={plot.stackedBars}
            markers={plot.releaseMarkers?.map(marker => Date.parse(marker.day))} />
        : <p className="report-empty">{t('report.emptyFiltered')}</p>)}
      {markerDate && <ul className="report-release-markers" aria-label={t('report.releaseMarkers')}>
        {plot?.releaseMarkers?.map(({id, day, name}) => (
          <li key={id}><time dateTime={day}>{markerDate(day)}</time> {name}</li>
        ))}
      </ul>}
      {scope && <ScopeIssues report={scope} />}
    </section>
  );
}
