import { useId, useState, type CSSProperties, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { DashboardWidget, DashboardWidgetData, QueryExportColumn } from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { Loading, Notice } from '../../ui/components';
import { issuePage } from '../issues/api';
import { ExternalPreview } from '../links/ExternalPreview';

import { DataTable, TableScroll, countOf, textOf, useCalendar, type Row } from './WidgetPresentation';
import { GadgetData } from './GadgetData';
import type { DashboardGadgetView } from './api';
import { columnLabel, statisticsFieldLabel } from './StatisticsField';

type Category = { label: string; count: number; color?: string };
function IssueTable({ fields, rows, label }: { fields: QueryExportColumn[]; rows: Row[]; label: string }) {
  const { number, t } = useText();
  const calendar = useCalendar();
  const format = (row: Row, field: QueryExportColumn) => {
    const value = row[field];
    if (typeof value === 'number') return number(value);
    if (Array.isArray(value)) return value.length ? value.join(', ') : t('issues.none');
    if (!value) return t('issues.none');
    if (field === 'key') return <Link className="dashboard-key" dir="ltr" to={issuePage(value)}>{value}</Link>;
    if (field === 'dueDate') return calendar.day(value);
    if (field === 'createdAt' || field === 'resolvedAt' || field === 'updatedAt') return calendar.timestamp(value);
    if (field === 'title') return <span className="dashboard-issue-title">{value}</span>;
    if (field === 'status') return <span className="dashboard-status">{value}</span>;
    return value;
  };
  return <DataTable label={label} headings={fields.map(field => t(columnLabel(field)))}
    rows={rows.map(row => fields.map(field => format(row, field)))} />;
}

const historyFields = new Map<string, MessageKey>([
  ['title', 'issues.field.title'], ['description', 'issues.field.description'], ['statusId', 'issues.field.status'],
  ['assigneeId', 'issues.field.assignee'], ['priorityId', 'issues.field.priority'], ['typeId', 'issues.field.type'],
  ['authorId', 'issues.field.author'], ['parentId', 'issues.field.parent'], ['sprint', 'boards.sprint'],
  ['storyPoints', 'boards.storyPoints'], ['dueDate', 'issues.field.dueDate'], ['labels', 'issues.field.labels'],
  ['projectId', 'issues.field.project'], ['resolvedAt', 'issues.field.resolvedAt'],
]);
function Activity({ rows }: { rows: Row[] }) {
  const { t } = useText();
  const calendar = useCalendar();
  return (
    <ol className="dashboard-activity">
      {rows.map((row, index) => {
        const key = textOf(row.key) ?? '';
        const actor = textOf(row.actor);
        const field = textOf(row.field);
        const at = textOf(row.at);
        const fieldLabel = historyFields.get(field ?? '');
        const action = field === 'created' ? t('dashboard.issueCreated') : field === 'comment'
          ? t('dashboard.activityComment') : fieldLabel
            ? t('dashboard.activityChanged', { field: t(fieldLabel) }) : t('dashboard.activityAction');
        return (
          <li key={index}>
            <div className="dashboard-activity-event">
              <strong>{actor ?? t('dashboard.blank')}</strong>
              <span>{action}</span>
              {at && <time dateTime={at}>{calendar.timestamp(at)}</time>}
            </div>
            <Link to={issuePage(key)} className="dashboard-activity-issue">
              <span className="dashboard-key" dir="ltr">{key}</span>
              <span>{textOf(row.title)}</span>
            </Link>
          </li>
        );
      })}
    </ol>
  );
}

function chartScale(values: number[]) {
  const maximum = Math.max(1, ...values);
  const step = Math.ceil(maximum / 4);
  const top = step * Math.ceil(maximum / step);
  const ticks = Array.from({ length: top / step + 1 }, (_, index) => index * step);
  return { top, ticks };
}

function ChartToggle({ table, setTable }: { table: boolean; setTable: (value: boolean) => void }) {
  const { t } = useText();
  return (
    <div className="dashboard-view-toggle" role="group" aria-label={t('dashboard.view')}>
      <button type="button" aria-pressed={!table} onClick={() => setTable(false)}>{t('dashboard.chart')}</button>
      <button type="button" aria-pressed={table} onClick={() => setTable(true)}>{t('dashboard.table')}</button>
    </div>
  );
}

const seriesColor = (category: Category, index: number) =>
  category.color ?? `var(--dashboard-series-${index % 8 + 1})`;

function pieSlices(categories: Category[]) {
  const total = categories.reduce((sum, row) => sum + row.count, 0);
  let current = 0;
  return categories.map((category, index) => {
    const start = current;
    current += total ? category.count / total * 100 : 0;
    return `${seriesColor(category,index)} ${start}% ${current}%`;
  }).join(', ');
}

export function Distribution({
  widget, rows, table, fieldNames, measure, formatMetric,
}: {
  widget: Pick<Extract<DashboardWidget, { kind: 'distribution' }>, 'field' | 'chart'>;
  rows: Row[]; table: boolean; fieldNames?: Record<string, string>; measure?: string; formatMetric?: (value: number) => string;
}) {
  const { number, t } = useText();
  const metric = measure ?? t('dashboard.count');
  const format = formatMetric ?? number;
  const categories: Category[] = rows.map(row => ({
    label: textOf(row.label) ?? t(widget.field === 'assignee' ? 'issues.unassigned' : 'dashboard.blank'),
    count: countOf(row.count), color: textOf(row.color) ?? undefined,
  }));
  if (table) {
    return <DataTable label={t('dashboard.distribution')} headings={[statisticsFieldLabel(t, widget.field, fieldNames), metric]}
      rows={categories.map(row => [row.label, format(row.count)])} />;
  }
  const hasOther = widget.field !== 'status' && categories.length > 8;
  const chartRows = hasOther ? categories.slice(0,7) : [...categories];
  if (hasOther) {
    chartRows.push({ label: t('dashboard.other'), count: categories.slice(7).reduce((sum, row) => sum + row.count, 0) });
  }
  if (widget.chart === 'pie') {
    return (
      <figure className="dashboard-pie">
        <div className="dashboard-pie-circle" aria-hidden="true" style={{ backgroundImage: `conic-gradient(${pieSlices(chartRows)})` }} />
        <figcaption className="dashboard-pie-legend">
          <span className="dashboard-axis-title">{metric}</span>
          <ul>{chartRows.map((category, index) => (
            <li key={index}>
              <span className="dashboard-chart-swatch" aria-hidden="true"
                style={{ '--dashboard-swatch': seriesColor(category,index) } as CSSProperties} />
              <span>{category.label}</span><strong>{format(category.count)}</strong>
            </li>
          ))}</ul>
        </figcaption>
      </figure>
    );
  }
  const { top, ticks } = chartScale(chartRows.map(row => row.count));
  return (
    <figure className="dashboard-bars">
      <ul>{chartRows.map((category, index) => (
        <li key={index}>
          <span>{category.label}</span>
          <div className="dashboard-bar-track" aria-hidden="true">
            <i style={{ width: `${category.count / top * 100}%`, backgroundColor: seriesColor(category,index) }} />
          </div>
          <strong>{format(category.count)}</strong>
        </li>
      ))}</ul>
      <div className="dashboard-bar-axis" aria-hidden="true">
        <div>{ticks.map(tick => <span key={tick}>{format(tick)}</span>)}</div>
      </div>
      <figcaption className="dashboard-axis-title">{metric}</figcaption>
    </figure>
  );
}

function Timeline({ rows, interval, table }: {
  rows: Row[]; interval: 'day' | 'week'; table: boolean;
}) {
  const { number, t } = useText();
  const calendar = useCalendar();
  const [cumulative, setCumulative] = useState(true);
  const points = rows.flatMap(row => {
    const day = textOf(row.day);
    return day ? [{
      day, created: countOf(cumulative ? row.createdTotal : row.created), resolved: countOf(cumulative ? row.resolvedTotal : row.resolved),
    }] : [];
  });
  const created = t('dashboard.created');
  const resolved = t('dashboard.resolved');
  const mode = <div className="dashboard-timeline-mode">
    <div className="dashboard-view-toggle" role="group" aria-label={t('dashboard.timelineMode')}>
      <button type="button" aria-pressed={cumulative} onClick={() => setCumulative(true)}>{t('dashboard.cumulative')}</button>
      <button type="button" aria-pressed={!cumulative} onClick={() => setCumulative(false)}>{t('dashboard.byPeriod')}</button>
    </div>
  </div>;
  if (table) {
    return <>{mode}<DataTable label={t('dashboard.createdResolved')} headings={[t('dashboard.date'), created, resolved]}
      rows={points.map(point => [
        interval === 'week' ? t('dashboard.weekOf', { date: calendar.day(point.day) }) : calendar.day(point.day),
        number(point.created), number(point.resolved),
      ])} /></>;
  }
  if (!points.length) return null;
  const { top, ticks } = chartScale(points.flatMap(point => [point.created, point.resolved]));
  const slot = 100 / points.length;
  const bar = slot * 0.32;
  const x = (index: number) => !cumulative ? slot * (index + 0.5)
    : points.length === 1 ? 50 : index * 100 / (points.length - 1);
  const y = (value: number) => 100 - value / top * 100;
  const series = ['created', 'resolved'] as const;
  const trace = (name: typeof series[number]) => points.map((point,index) => `${x(index)},${y(point[name])}`);
  const area = [...trace('created'), ...trace('resolved').reverse()].join(' ');
  const markerCount = Math.min(points.length, 3);
  const markers = Array.from({ length: markerCount },
    (_, index) => Math.round(index * (points.length - 1) / Math.max(1, markerCount - 1)));
  return (
    <>{mode}<figure className="dashboard-timeline">
      <figcaption className="dashboard-axis-title">{t('dashboard.count')}</figcaption>
      <div className="dashboard-plot">
        <div className="dashboard-y-ticks">
          {[...ticks].reverse().map(tick => <span key={tick}>{number(tick)}</span>)}
        </div>
        <div className="dashboard-plot-body" style={{ '--dashboard-tick-count': ticks.length - 1 } as CSSProperties}>
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            {cumulative ? <>
              <polygon className="dashboard-timeline-difference" points={area} fillRule="evenodd" />
              {series.map(name => <polyline key={name} className={'dashboard-line dashboard-line-' + name}
                points={trace(name).join(' ')} vectorEffect="non-scaling-stroke" />)}
            </> : series.map((name, seriesIndex) => points.map((point,index) =>
              <rect key={name + point.day} className={'dashboard-timeline-bar dashboard-line-' + name}
                x={x(index) + (seriesIndex - 1) * bar} y={y(point[name])} width={bar} height={100-y(point[name])} />,
            ))}
          </svg>
          {cumulative && points.length <= 12 && series.map(name => points.map((point, index) => (
            <span key={name + point.day} className={'dashboard-line-dot dashboard-line-' + name}
              style={{ left: `${x(index)}%`, top: `${y(point[name])}%` }} aria-hidden="true" />
          )))}
        </div>
      </div>
      <div className="dashboard-x-ticks" data-single={markers.length === 1}>
        {markers.map(index => {
          const point = points[index]!;
          return <time key={point.day} dateTime={point.day}>{calendar.shortDay(point.day)}</time>;
        })}
      </div>
      <div className="dashboard-axis-title dashboard-x-title">{t('dashboard.date')}</div>
      <ul className="dashboard-line-legend">
        {series.map(name => <li key={name}><i className={'dashboard-line-' + name} data-bar={!cumulative} aria-hidden="true" />{t(`dashboard.${name}`)}</li>)}
      </ul>
    </figure></>
  );
}

export function Matrix({ widget, data }: {
  widget: Pick<Extract<DashboardWidget, { kind: 'matrix' }>, 'first' | 'second'>;
  data: Pick<DashboardWidgetData, 'rows' | 'axes' | 'truncated' | 'fieldNames'>;
}) {
  const { number, t } = useText();
  const cells = new Map<string | null, Map<string | null, number>>();
  for (const row of data.rows) {
    const first = textOf(row.first);
    const second = textOf(row.second);
    if (!cells.has(first)) cells.set(first, new Map());
    cells.get(first)!.set(second, countOf(row.count));
  }
  const columns = data.axes?.second ?? [];
  const format = (label: string | null) => label ?? t('dashboard.blank');
  return (
    <TableScroll label={t('dashboard.matrix')}>
      <table className="dashboard-table dashboard-matrix">
        <caption className="sr-only">{t('dashboard.matrix')}</caption>
        <thead><tr>
          <th scope="col">{statisticsFieldLabel(t, widget.first, data.fieldNames)}</th>
          {columns.map((label, index) => <th scope="col" key={index}>{format(label)}</th>)}
        </tr></thead>
        <tbody>{data.axes?.first.map((label, index) => (
          <tr key={index}>
            <th scope="row">{format(label)}</th>
            {columns.map((column, position) => {
              const count = cells.get(label)?.get(column);
              return <td key={position} data-nonzero={!!count}>{count === undefined && data.truncated ? t('issues.none') : number(count ?? 0)}</td>;
            })}
          </tr>
        ))}</tbody>
      </table>
    </TableScroll>
  );
}

export function WidgetData({
  dashboardId, widget, data, tools, pending, retry, retryFavoriteCount,
}: {
  dashboardId: string; widget: DashboardWidget; data?: DashboardGadgetView; tools?: ReactNode; pending?: boolean; retry: () => void;
  retryFavoriteCount: (filterId: string) => void;
}) {
  const { locale, number, t } = useText();
  const headingId = useId();
  const [table, setTable] = useState(false);
  const heading = t(`dashboard.${widget.kind}`);
  const errorCode = widget.kind === 'unavailable' ? 'NOT_FOUND' : data?.error?.code;
  let detail: string | undefined;
  if (widget.kind === 'distribution' || widget.kind === 'heatMap' || widget.kind === 'workloadPie') detail = statisticsFieldLabel(t, widget.field, data?.fieldNames);
  if (widget.kind === 'matrix') detail = [widget.first, widget.second].map(field => statisticsFieldLabel(t, field, data?.fieldNames)).join(' × ');
  if ('days' in widget) detail = t('dashboard.periodSummary', { days: widget.days });
  const chart = [
    'distribution','createdResolved','averageAge','averageTimeInStatus','averageTimesInStatus','bubble',
    'recentlyCreated','resolutionTime','sprintBurndown','timeSince','timeToFirstResponse','heatMap','workloadPie',
  ].includes(widget.kind);
  const rows = data?.rows ?? [];
  const showWithoutRows = ['calendar','quickLinks','introduction','richText','spacer'].includes(widget.kind);
  const gadgetContent = !['results','assigned','activity','distribution','createdResolved','matrix','inProgress','voted',
    'watched','labels','heatMap','workloadPie','spacer'].includes(widget.kind);
  if (widget.kind === 'spacer' && !tools) return <div aria-hidden="true" style={{height: widget.height ?? 64}} />;
  return (
    <article className="dashboard-widget" aria-labelledby={headingId} tabIndex={-1}>
      <header className="dashboard-widget-head">
        <div>
          <h2 id={headingId}>{heading}</h2>
          {detail && <p>{detail}</p>}
        </div>
        <div className="dashboard-widget-tools">
          {chart && !data?.error && !!rows.length && <ChartToggle table={table} setTable={setTable} />}
          {tools}
        </div>
      </header>
      {errorCode ? (
        <div className="dashboard-widget-message dashboard-widget-error">
          {data?.error?.status === 404 && widget.source?.kind === 'filter'
            ? <p role="status">{t('dashboard.missingFilter')}</p> : data?.error?.status === 404 && widget.kind === 'externalPage'
              ? <p role="status">{t('dashboard.externalPageUnavailable')}</p> : <Notice error={errorCode} />}
          {widget.kind !== 'unavailable' && <button className="btn" type="button" onClick={event => {
            event.currentTarget.closest('article')?.focus();
            retry();
          }}>{t('workspace.retry')}</button>}
        </div>
      ) : pending ? <p className="dashboard-widget-message">{t('dashboard.pendingWidget')}</p>
        : !data ? <div className="dashboard-widget-message"><Loading /></div>
        : (
          <div className={widget.kind === 'externalPage' && data.page ? 'dashboard-widget-content dashboard-widget-page' : 'dashboard-widget-content'}>
            {data.page && widget.kind === 'externalPage' && (
              <ExternalPreview key={data.page.id + '/' + data.page.version} url={data.page.url} title={data.page.title}
                display={data.page.display} preview={data.page.preview ?? undefined} />
            )}
            {!rows.length && !showWithoutRows && !data.page && <p className="dashboard-widget-message">{t(widget.source ? 'dashboard.noData' : 'dashboard.noGadgetData')}</p>}
            {!!rows.length && widget.kind === 'results' && <IssueTable fields={widget.fields} rows={rows} label={heading} />}
            {!!rows.length && (widget.kind === 'assigned' || widget.kind === 'inProgress' || widget.kind === 'voted' || widget.kind === 'watched') &&
              <IssueTable fields={['key', 'title', 'status', 'updatedAt']} rows={rows} label={heading} />}
            {!!rows.length && widget.kind === 'activity' && <Activity rows={rows} />}
            {!!rows.length && widget.kind === 'distribution' && <Distribution widget={widget} rows={rows} table={table} fieldNames={data?.fieldNames} />}
            {!!rows.length && widget.kind === 'createdResolved' && <Timeline rows={rows} interval={widget.interval} table={table} />}
            {!!rows.length && widget.kind === 'matrix' && <Matrix widget={widget} data={data} />}
            {!!rows.length && widget.kind === 'labels' && <ul className="dashboard-labels dashboard-gadget-content">
              {rows.flatMap(row => {
                const label = textOf(row.label);
                if (!label) return [];
                const condition = 'labels = ' + JSON.stringify(label);
                const q = textOf(row.searchQuery) ?? condition;
                return [<li key={label}><Link to={'/search?' + new URLSearchParams({q})}>{label}<span>{number(countOf(row.count))}</span></Link></li>];
              })}
            </ul>}
            {!!rows.length && widget.kind === 'heatMap' && (table ? <Distribution widget={{field: widget.field, chart: 'bar'}}
              rows={rows} table fieldNames={data.fieldNames} /> : <ul className="dashboard-heatmap dashboard-gadget-content">
              {rows.map((row, index) => {
                const weight = countOf(row.count) / Math.max(1, countOf(rows[0]?.count));
                return <li key={index} style={{ background: `color-mix(in srgb, var(--accent) ${7 + weight * 28}%, var(--surface))` }}>
                  <span>{textOf(row.label) ?? t('dashboard.blank')}</span><strong>{number(countOf(row.count))}</strong>
                </li>;
              })}
            </ul>)}
            {!!rows.length && widget.kind === 'workloadPie' && <Distribution widget={{field: widget.field, chart: 'pie'}}
              rows={rows} table={table} fieldNames={data.fieldNames} measure={t(`dashboard.measure.${widget.measure}`)}
              formatMetric={value => new Intl.NumberFormat(locale, {style: 'unit', unit: 'hour', maximumFractionDigits: 2}).format(value / 3600)} />}
            {gadgetContent && (!!rows.length || showWithoutRows) && <div className="dashboard-gadget-content">
              <GadgetData dashboardId={dashboardId} widget={widget} rows={rows} heading={heading} table={table}
                favoriteCounts={data.favoriteCounts} retryFavoriteCount={retryFavoriteCount} />
            </div>}
            {widget.kind === 'spacer' && <p className="dashboard-widget-message">{t('dashboard.spacerSize', {height: number(widget.height ?? 64)})}</p>}
            {data.total !== undefined && data.searchQuery !== undefined && <footer className="dashboard-table-footer">
              <span>{t('dashboard.shown', {shown:number(rows.length), total:number(data.total)})}</span>
              <Link to={'/search?' + new URLSearchParams({q:data.searchQuery}).toString()}>{t('dashboard.openSearch')}</Link>
            </footer>}
            {data.truncated && <p className="dashboard-truncated">{t('dashboard.truncated')}</p>}
          </div>
        )}
    </article>
  );
}
