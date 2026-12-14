import { Link } from 'react-router-dom';
import type { DashboardWidget } from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { issuePage } from '../issues/api';
import { DataTable, countOf, textOf, useCalendar, type Row } from './WidgetPresentation';

type Point = {day: string; values: (number | null)[]};
type Series = {label: string; color: number; mark?: 'step' | 'dashed'};

export function SeriesChart({points, series, heading, table, stacked}: {
  points: readonly Point[]; series: readonly Series[]; heading: string; table: boolean; stacked?: boolean;
}) {
  const {t, locale} = useText();
  const {day, shortDay, timestamp} = useCalendar();
  const format = new Intl.NumberFormat(locale, {maximumFractionDigits: 2});
  const tickFormat = new Intl.NumberFormat(locale, {notation: 'compact', maximumFractionDigits: 1});
  if (table) return <DataTable label={heading} headings={[t('dashboard.date'), ...series.map(({label}) => label)]}
    rows={points.map(point => [point.day.length > 10 ? timestamp(point.day) : day(point.day),
      ...point.values.map(value => value === null ? t('issues.none') : format.format(value))])} />;
  if (!points.some(point => point.values.some(value => value !== null))) return <p className="dashboard-widget-message">{t('dashboard.noData')}</p>;
  const peak = points.reduce((max, {values}) => {
    const numbers = values.map(value => value ?? 0);
    return Math.max(max, stacked ? numbers.reduce((sum, value) => sum + value, 0) : Math.max(...numbers));
  }, 1);
  const top = Math.min(Number.MAX_VALUE, Math.ceil(peak / 4) * 4);
  const start = Date.parse(points[0]!.day);
  const span = Date.parse(points.at(-1)!.day) - start;
  const px = (index: number) => span > 0 ? 3 + 94 * ((Date.parse(points[index]!.day) - start) / span) : 50;
  const py = (value: number) => 100 - 100 * (value / top);
  const barWidth = Math.min(6, 86 / points.length);
  const shown = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])];
  return <figure className="dashboard-timeline" aria-label={heading}>
    <div className="dashboard-plot">
      <div className="dashboard-y-ticks" aria-hidden="true">{[4,3,2,1,0].map(tick => <span key={tick}>{tickFormat.format(top * (tick / 4))}</span>)}</div>
      <div className="dashboard-plot-body dashboard-series-plot">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true" className="dashboard-gadget-traces">
          {stacked ? points.map(({values}, index) => {
            let accumulated = 0;
            return <g key={index}>{values.map((value, position) => {
              const height = 100 * ((value ?? 0) / top);
              const y = py(accumulated + (value ?? 0));
              accumulated += value ?? 0;
              return <rect key={position} x={px(index) - barWidth / 2} y={y} width={barWidth} height={height}
                fill={`var(--dashboard-series-${series[position]!.color})`} />;
            })}</g>;
          }) : series.map(({color, mark}, position) => {
            let path = '';
            let drawing = false;
            const dots: {x: number; y: number}[] = [];
            for (const [index, {values}] of points.entries()) {
              const value = values[position];
              if (value === null || value === undefined) {drawing = false; continue;}
              const x = px(index), y = py(value);
              path += drawing && mark === 'step' ? ' H' + x + ' V' + y : (drawing ? ' L' : ' M') + x + ' ' + y;
              drawing = true;
              dots.push({x, y});
            }
            return <g key={position} style={{color: `var(--dashboard-series-${color})`}}>
              <path d={path} vectorEffect="non-scaling-stroke" strokeDasharray={mark === 'dashed' ? '4 3' : undefined} />
              {dots.length <= 12 && dots.map(({x,y}, index) => <line key={index} x1={x} y1={y} x2={x} y2={y} vectorEffect="non-scaling-stroke" />)}
            </g>;
          })}
        </svg>
      </div>
    </div>
    <div className="dashboard-x-ticks" data-single={shown.length === 1}>
      {shown.map(index => <time key={index} dateTime={points[index]!.day}>{shortDay(points[index]!.day)}</time>)}
    </div>
    <ul className="dashboard-line-legend">
      {series.map(({label, color}) => <li key={label}><i style={{borderColor: `var(--dashboard-series-${color})`}} aria-hidden="true" />{label}</li>)}
    </ul>
  </figure>;
}

type MetricWidget = Extract<DashboardWidget, {kind: 'averageAge' | 'averageTimeInStatus' | 'averageTimesInStatus' |
  'recentlyCreated' | 'resolutionTime' | 'timeSince' | 'timeToFirstResponse'}>;
export function MetricChart({widget, rows, heading, table}: {widget: MetricWidget; rows: Row[]; heading: string; table: boolean}) {
  const {t} = useText();
  const unitLabel: MessageKey = widget.kind === 'averageAge' || widget.kind === 'resolutionTime' ? `dashboard.unit.${widget.unit ?? 'days'}`
    : widget.kind === 'timeToFirstResponse' ? 'dashboard.unit.hours'
      : widget.kind === 'averageTimeInStatus' ? 'dashboard.unit.days' : 'dashboard.count';
  const metrics = widget.kind === 'recentlyCreated'
    ? [{key:'resolved', label:t('dashboard.resolved'), color:1}, {key:'unresolved', label:t('dashboard.unresolved'), color:5}]
    : [{key:widget.kind === 'timeSince' ? 'count' : 'value', label:t(unitLabel), color:2}];
  const points = rows.flatMap(row => {
    const day = textOf(row.day);
    return day ? [{day, values:metrics.map(({key}) => typeof row[key] === 'number' ? row[key] : null)}] : [];
  });
  return <SeriesChart points={points} series={metrics} heading={heading} table={table} stacked={widget.kind === 'recentlyCreated'} />;
}

function bubbleAxis(maximum: number, logarithmic: boolean) {
  const scale = logarithmic ? Math.log1p : (value: number) => value;
  const limit = Math.max(1, maximum);
  const step = Math.max(1, Math.ceil(limit / 4));
  const logStep = Math.max(1, Math.ceil(Math.log10(limit) / 3));
  const ticks = logarithmic
    ? [0, ...Array.from({length: Math.ceil(Math.log10(limit) / logStep) + 1}, (_, index) => 10 ** (index * logStep))]
    : Array.from({length: Math.ceil(limit / step) + 1}, (_, index) => index * step);
  const top = scale(ticks.at(-1)!);
  return {ticks, position: (value: number) => scale(value) / top * 100};
}

export function Bubbles({widget, rows, heading, table}: {
  widget: Extract<DashboardWidget, {kind: 'bubble'}>; rows: Row[]; heading: string; table: boolean;
}) {
  const {number, t} = useText();
  const ageLabel = t('dashboard.ageDays'), commentLabel = t('dashboard.commentsMetric'), sizeLabel = t(`dashboard.${widget.sizeBy}`);
  const entries = rows.flatMap(row => {
    const key = textOf(row.key);
    return key ? [{key, title: textOf(row.title), age: countOf(row.ageDays), comments: countOf(row.comments), size: countOf(row.size)}] : [];
  });
  if (table) return <DataTable label={heading} headings={[t('dashboard.issueNumber'), t('issues.field.title'), ageLabel, commentLabel, sizeLabel]}
    rows={entries.map(({key, title, age, comments, size}) => [<Link to={issuePage(key)} key={key} dir="ltr">{key}</Link>, title, number(age), number(comments), number(size)])} />;
  const age = bubbleAxis(Math.max(0, ...entries.map(entry => entry.age)), widget.scale === 'log');
  const comments = bubbleAxis(Math.max(0, ...entries.map(entry => entry.comments)), widget.scale === 'log');
  const maxSize = Math.max(1, ...entries.map(({size}) => size));
  return <figure className="dashboard-bubbles" aria-label={heading}>
    <span>{commentLabel}</span>
    <div className="dashboard-bubble-chart">
      <div className="dashboard-bubble-y-ticks" aria-hidden="true" style={{minWidth: number(comments.ticks.at(-1)!).length + 'ch'}}>
        {comments.ticks.map(tick => <span key={tick} style={{bottom: `${comments.position(tick)}%`}}>{number(tick)}</span>)}
      </div>
      <div className="dashboard-bubble-plot">
        <svg className="dashboard-bubble-grid" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {comments.ticks.map(tick => {
            const y = 100 - comments.position(tick);
            return <line key={tick} x1={0} x2={100} y1={y} y2={y} vectorEffect="non-scaling-stroke" />;
          })}
          {age.ticks.map(tick => {
            const x = age.position(tick);
            return <line key={tick} x1={x} x2={x} y1={0} y2={100} vectorEffect="non-scaling-stroke" />;
          })}
        </svg>
        {entries.map(({key, title, age: days, comments: count, size}) => {
          const x = age.position(days), y = comments.position(count);
          const diameter = 8 + 24 * Math.sqrt(size / maxSize);
          const color = x + y >= 135 ? 5 : x + y >= 70 ? 3 : 1;
          const label = `${key} ${title ?? ''} · ${ageLabel} ${number(days)} · ${commentLabel} ${number(count)} · ${sizeLabel} ${number(size)}`;
          return <Link key={key} className="dashboard-bubble" to={issuePage(key)} aria-label={label} title={label}
            style={{left: `${x}%`, bottom: `${y}%`, width: diameter, height: diameter, backgroundColor: `var(--dashboard-series-${color})`}} />;
        })}
      </div>
      <div className="dashboard-bubble-x-ticks" aria-hidden="true">
        {age.ticks.map(tick => <span key={tick} style={{left: `${age.position(tick)}%`}}>{number(tick)}</span>)}
      </div>
    </div>
    <figcaption>{t('dashboard.bubbleAxes', {age: ageLabel, size: sizeLabel})}</figcaption>
  </figure>;
}
