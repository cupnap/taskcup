import {useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent} from 'react';
import {Link} from 'react-router-dom';
import type {TimelineSnapshot} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Icon} from '../../ui/icon';
import {issuePage} from '../issues/api';
import {
  addTimelineDays, buildTimelineLayout, formatTimelineDate, formatTimelineTick, shiftedTimelineDates, timelineDaysBetween,
  timelineDefaultDuration, timelineHeaderHeight, timelineRowHeight, timelineTrackHeight,
  type PositionedTimelineRow, type TimelineChartRow, type TimelineDates, type TimelineDragMode, type TimelineLayoutInput,
} from './calendar';
import './gantt.css';

type Dependency = TimelineSnapshot['dependencies'][number];
type GanttProps<Row extends TimelineChartRow> = TimelineLayoutInput<Row> & {
  focusTodayToken?: number;
  focusDate?: string;
  onToggle?: (id: string) => void;
  onEditDates?: (row: Row, dates?: TimelineDates) => void;
  onDependency?: (dependency: Dependency) => void;
  onCollapsedDependencies?: (row: Row, dependencies: readonly Dependency[]) => void;
  onDependencyCreate?: (row: Row, target?: Row) => void;
  onCreateChild?: (row: Row) => void;
  canCreateChild?: (row: Row) => boolean;
};

function barStyle(x: number, width: number, color?: string | null): CSSProperties {
  return {left: x, width, '--gantt-epic-color': color ?? undefined} as CSSProperties;
}

function IssueCell<Row extends TimelineChartRow>({item, props, dependencies}: {
  item: PositionedTimelineRow<Row>; props: GanttProps<Row>; dependencies?: readonly Dependency[];
}) {
  const {t, number, direction} = useText();
  const {row, y, depth, hasChildren} = item;
  const closed = props.collapsed?.has(row.id);
  const title = row.key + ' · ' + row.title;
  const done = number(row.progress.done);
  const total = number(row.progress.total);
  const progress = done + '/' + total;
  const progressLabel = t('timeline.chart.progress', {done, total});
  const dependencyLabel = t('timeline.chart.dependencies', {key: row.key});
  const identity = <>
    <span className="timeline-issue-key">{row.draft ? row.badge : row.key}</span>
    <span className="timeline-issue-title" dir={direction === 'rtl' ? 'auto' : undefined}>{row.title}</span>
  </>;
  return <div className="timeline-issue-row" data-issue-key={row.key} data-epic={row.epic} style={{top: y, height: timelineRowHeight}}>
    {depth > 0 && <div className="timeline-issue-indent" style={{'--timeline-depth': depth} as CSSProperties} />}
    {hasChildren && props.onToggle
      ? <button type="button" className="timeline-row-button" aria-label={t(closed ? 'timeline.chart.expand' : 'timeline.chart.collapse', {key: row.key})}
        aria-expanded={!closed} onClick={() => props.onToggle?.(row.id)}><Icon name={closed ? 'chevron' : 'down'} /></button>
      : <span className="timeline-icon-pad" />}
    <span className="timeline-issue-icon"><Icon name={row.hierarchyLevel > 0 ? 'bolt' : 'checkSquare'} /></span>
    {row.draft ? <span className="timeline-row-link" title={row.title}>{identity}</span>
      : <Link className="timeline-row-link" to={issuePage(row.key)} title={title} aria-label={title}>{identity}</Link>}
    {row.badge && !row.draft && <span className="timeline-draft-badge" title={row.badge} aria-label={row.badge}>
      <Icon name="file"/><span className="sr-only">{row.badge}</span>
    </span>}
    {row.hierarchyLevel > 0 && props.showProgress !== false && row.progress.total > 0 &&
      <span className="timeline-epic-count" role="img" title={progressLabel} aria-label={progressLabel}>
        {progress}
      </span>}
    {!!dependencies?.length && props.onCollapsedDependencies &&
      <button className="timeline-row-button timeline-collapsed-links" type="button" title={dependencyLabel}
        aria-label={dependencyLabel} onClick={() => props.onCollapsedDependencies?.(row, dependencies)}><Icon name="link" /></button>}
    {props.onCreateChild && (props.canCreateChild?.(row) ?? row.hierarchyLevel > 0) &&
      <button className="timeline-row-button timeline-create-child" type="button" title={t('timeline.chart.child', {key: row.key})}
        aria-label={t('timeline.chart.child', {key: row.key})} onClick={() => props.onCreateChild?.(row)}><Icon name="plus" /></button>}
  </div>;
}

type Drag<Row extends TimelineChartRow> = {
  mode: TimelineDragMode; pointerId: number; x: number; delta: number; moved: boolean;
  row: Row; dates: NonNullable<PositionedTimelineRow['dates']>; dayWidth: number;
};

function ScheduleBar<Row extends TimelineChartRow>({item, props, dayWidth}: {
  item: PositionedTimelineRow<Row>; props: GanttProps<Row>; dayWidth: number;
}) {
  const {t, locale, number, direction} = useText();
  const {bar, dates, row, fromSprint} = item;
  const drag = useRef<Drag<Row> | null>(null);
  const [preview, setPreview] = useState<typeof dates>(null);
  const suppressClick = useRef(false);
  const linkOrigin = useRef<{x: number; y: number} | null>(null);
  const edit = row.canEditDates && !fromSprint ? props.onEditDates : undefined;

  function begin(event: PointerEvent<HTMLButtonElement>, mode: TimelineDragMode) {
    if (!dates || event.button !== 0 || !event.isPrimary) return;
    suppressClick.current = false;
    drag.current = {mode, pointerId: event.pointerId, x: event.clientX, delta: 0, moved: false, row, dates, dayWidth};
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const distance = event.clientX - current.x;
    if (Math.abs(distance) > 4) current.moved = true;
    if (!current.moved) return;
    current.delta = Math.round(distance / current.dayWidth);
    setPreview(shiftedTimelineDates(current.dates, current.mode, current.delta));
  }

  function finish(event: PointerEvent<HTMLButtonElement>, cancelled: boolean) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null;
    setPreview(null);
    suppressClick.current = current.moved || cancelled;
    if (!cancelled && current.moved && current.delta !== 0) {
      const next = shiftedTimelineDates(current.dates, current.mode, current.delta);
      edit?.(current.row, {
        startDate: current.mode === 'end' ? current.row.startDate : next.startDate,
        dueDate: current.mode === 'start' ? current.row.dueDate : next.dueDate,
      });
    }
  }

  function dragHandlers(mode: TimelineDragMode) {
    return {
      onPointerDown: (event: PointerEvent<HTMLButtonElement>) => begin(event, mode),
      onPointerMove: move,
      onPointerUp: (event: PointerEvent<HTMLButtonElement>) => finish(event, false),
      onPointerCancel: (event: PointerEvent<HTMLButtonElement>) => finish(event, true),
      onLostPointerCapture: (event: PointerEvent<HTMLButtonElement>) => finish(event, true),
      onClick: (event: MouseEvent<HTMLButtonElement>) => {
        if (event.detail === 0 || !suppressClick.current) edit?.(row);
        suppressClick.current = false;
      },
    };
  }

  if (props.childScheduling === 'off' && row.hierarchyLevel === 0) return null;
  if (!dates || !bar) {
    const label = t(dates ? 'timeline.chart.outside' : 'timeline.chart.noDates');
    if (!edit) return <span className="timeline-no-dates"><span dir={direction}>{label}</span></span>;
    return <>
      {!dates && <div className="timeline-empty-track" aria-hidden="true"
        onClick={event => {
          const offset = event.clientX - event.currentTarget.getBoundingClientRect().left;
          const day = Math.max(0, Math.min(props.days - 1, Math.floor(offset / dayWidth)));
          const startDate = addTimelineDays(props.start, day);
          edit(row, {startDate, dueDate: addTimelineDays(startDate, timelineDefaultDuration[props.scale] - 1)});
        }} />}
      <button type="button" className="timeline-no-dates timeline-date-action" onClick={() => edit(row)}
        aria-label={t(dates ? 'timeline.chart.edit' : 'timeline.chart.schedule', {key: row.key})}>
        <Icon name="calendar" /><span dir={direction}>{label}</span>
      </button>
    </>;
  }

  const displayed = preview ?? dates;
  const start = Math.max(0, timelineDaysBetween(props.start, displayed.startDate) * dayWidth);
  const end = Math.min(props.days * dayWidth, (timelineDaysBetween(props.start, displayed.dueDate) + 1) * dayWidth);
  const datesText = formatTimelineDate(displayed.startDate, locale) + ' – ' + formatTimelineDate(displayed.dueDate, locale);
  const percent = row.progress.total > 0 ? row.progress.done / row.progress.total * 100 : 0;
  const progressText = row.hierarchyLevel > 0 && props.showProgress !== false && row.progress.total > 0
    ? t('timeline.chart.progress', {done: number(row.progress.done), total: number(row.progress.total)}) : '';
  const tooltip = [row.key, datesText, progressText].filter(Boolean).join(' · ');
  const body = <>{progressText && <span className="timeline-progress-fill" style={{width: percent + '%'}} />}
    <span className="timeline-bar-text" aria-hidden="true">{row.key}</span></>;
  const linkLabel = t('timeline.chart.link', {key: row.key});
  const editLabel = t('timeline.chart.edit', {key: row.key});
  const color = row.barColor ?? (row.epic ? row.color : null);
  return <div className="timeline-bar-frame" style={barStyle(start, Math.max(1, end - start), color)}
    data-status={row.status} data-epic={row.epic} data-colored={!!row.barColor} data-dragging={!!preview} data-sprint-dates={fromSprint || undefined}>
    {edit
      ? <button type="button" className="timeline-schedule-bar" title={tooltip}
        aria-label={editLabel} aria-description={datesText} {...dragHandlers('move')}>{body}</button>
      : <span className="timeline-schedule-bar" title={tooltip}><span className="sr-only">{tooltip}</span>{body}</span>}
    {edit && bar.width >= 22 && <>
      <button type="button" tabIndex={-1} className="timeline-resize timeline-resize-start"
        aria-label={t('timeline.chart.start', {key: row.key})} {...dragHandlers('start')} />
      <button type="button" tabIndex={-1} className="timeline-resize timeline-resize-end"
        aria-label={t('timeline.chart.end', {key: row.key})} {...dragHandlers('end')} />
    </>}
    {props.onDependencyCreate && <button type="button" className="timeline-link-point" title={linkLabel} aria-label={linkLabel}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return;
        suppressClick.current = false;
        linkOrigin.current = {x: event.clientX, y: event.clientY};
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerUp={event => {
        const origin = linkOrigin.current;
        linkOrigin.current = null;
        if (!origin || Math.hypot(event.clientX - origin.x, event.clientY - origin.y) <= 6) return;
        suppressClick.current = true;
        const rowId = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-timeline-row]')?.dataset.timelineRow;
        const target = props.rows.find(candidate => candidate.id !== row.id && candidate.id === rowId);
        if (target) props.onDependencyCreate?.(row, target);
      }}
      onPointerCancel={() => {linkOrigin.current = null; suppressClick.current = true;}}
      onClick={event => {
        if (event.detail === 0 || !suppressClick.current) props.onDependencyCreate?.(row);
        suppressClick.current = false;
      }}><Icon name="link" /></button>}
  </div>;
}

function DependencyLines({layout, onSelect}: {
  layout: ReturnType<typeof buildTimelineLayout>; onSelect?: (dependency: Dependency) => void;
}) {
  const {t} = useText();
  function activate(event: KeyboardEvent<SVGGElement>, dependency: Dependency) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    onSelect?.(dependency);
  }
  if (!layout.dependencies.length) return null;
  return <svg className="timeline-dependency-layer" width={layout.width} height={layout.height}>
    {layout.dependencies.map(({dependency, points, conflict}) => {
      const resolved = {...dependency, conflict};
      const label = t(conflict ? 'timeline.chart.conflict' : 'timeline.chart.blocks', {source: dependency.sourceKey, target: dependency.targetKey});
      const path = points.map(point => point.join(',')).join(' ');
      const [x, y] = points.at(-1)!;
      return <g key={dependency.id} className="timeline-dependency" data-source-key={dependency.sourceKey}
        data-target-key={dependency.targetKey} data-conflict={conflict} role={onSelect ? 'button' : 'img'} aria-label={label}
        tabIndex={onSelect ? 0 : undefined} onKeyDown={event => activate(event, resolved)}>
        <title>{label}</title>
        {onSelect && <polyline className="timeline-dependency-target" points={path} onClick={() => onSelect(resolved)} />}
        <polyline className="timeline-dependency-line" points={path} />
        <path className="timeline-dependency-arrow" d={`M${x - 6},${y - 4} L${x},${y} L${x - 6},${y + 4} Z`} />
      </g>;
    })}
  </svg>;
}

export function TimelineGantt<Row extends TimelineChartRow>(props: GanttProps<Row>) {
  const {t, locale, direction} = useText();
  const {scale, start, today, focusTodayToken} = props;
  const layout = buildTimelineLayout(props);
  const {width, height, todayX, ticks} = layout;
  const focusX = props.focusDate ? timelineDaysBetween(start, props.focusDate) * layout.dayWidth : todayX;
  const viewport = useRef<HTMLDivElement>(null);
  const frozen = useRef<HTMLDivElement>(null);
  const releaseRows = [...new Set(layout.releases.map(({y}) => y))];
  const todayLabel = t('timeline.chart.today') + ' · ' + formatTimelineDate(today, locale);

  useLayoutEffect(() => {
    const view = viewport.current;
    const labels = frozen.current;
    if (!view || !labels) return;
    const plotWidth = () => view.clientWidth - labels.offsetWidth;
    let previousWidth = plotWidth();
    const centerDate = (available: number) => {
      if (focusX !== null) view.scrollLeft = Math.max(0, focusX - available * 0.37);
    };
    if (focusX === null) {
      view.scrollLeft = 0;
      return;
    }
    centerDate(previousWidth);
    const observer = new ResizeObserver(() => {
      // Filtering, collapsing and paging can change chart height. Preserve the
      // user's scroll position unless the space available for dates changed.
      const available = plotWidth();
      if (available === previousWidth) return;
      previousWidth = available;
      centerDate(available);
    });
    observer.observe(view);
    observer.observe(labels);
    return () => observer.disconnect();
  }, [start, scale, focusX, focusTodayToken]);

  return <div ref={viewport} className="timeline-gantt" dir="ltr" role="region" tabIndex={0} aria-label={t('timeline.chart.title')}
    style={{'--timeline-width': width + 'px', '--timeline-height': height + 'px'} as CSSProperties}>
    <div ref={frozen} className="timeline-frozen">
      <div className="timeline-frozen-header" style={{height: timelineHeaderHeight}}><span dir={direction}>{t('timeline.chart.issues')}</span></div>
      {layout.sprints.map(({sprint, y}) => <div key={sprint.id} className="timeline-track-label"
        style={{top: y, height: timelineTrackHeight}} title={sprint.name}>
        <Icon name="calendar" /><span dir={direction}><small>{t('timeline.chart.sprint')}</small> {sprint.name}</span>
      </div>)}
      {releaseRows.map((y, index) => <div key={y} className="timeline-track-label" style={{top: y, height: timelineTrackHeight}}>
        {index === 0 && <><Icon name="flag" /><span dir={direction}>{t('timeline.chart.release')}</span></>}
      </div>)}
      {layout.groups.map(({id, label, y}) => <h3 key={id} className="timeline-track-label timeline-group-label"
        style={{top: y, height: timelineTrackHeight}} title={label} dir={direction}>{label}</h3>)}
      {layout.rows.map(item => <IssueCell key={item.row.id} item={item} props={props}
        dependencies={layout.collapsedDependencies.get(item.row.id)} />)}
    </div>
    <div className="timeline-plot">
      <div className="timeline-ruler" style={{height: timelineHeaderHeight}} aria-hidden="true" />
      {ticks.map(tick => <div className="timeline-grid-column" key={tick.date} style={barStyle(tick.x, tick.width)} aria-hidden="true">
        <span className="timeline-tick" style={{height: timelineHeaderHeight}}><span dir={direction}>{formatTimelineTick(tick.date, scale, locale, fields => t('timeline.quarter', fields))}</span></span>
      </div>)}
      {(!layout.rows.length && !layout.sprints.length && !layout.releases.length) && <div className="timeline-blank" />}
      {layout.sprints.map(({sprint, y, bar}) => <div key={sprint.id} className="timeline-plot-track"
        style={{top: y, height: timelineTrackHeight}}>
        <div className="timeline-sprint-bar" data-status={sprint.status} style={barStyle(bar.x, bar.width)} title={sprint.name} dir={direction === 'rtl' ? 'auto' : undefined}>{sprint.name}</div>
      </div>)}
      {releaseRows.map(y => <div key={y} className="timeline-plot-track" style={{top: y, height: timelineTrackHeight}} />)}
      {layout.groups.map(({id, y}) => <div key={id} className="timeline-plot-track timeline-group-track"
        style={{top: y, height: timelineTrackHeight}} />)}
      {layout.releases.map(({release, x, y}) => {
        const label = t(release.released ? 'timeline.chart.releaseDone' : 'timeline.chart.releasePlanned',
          {name: release.name, date: formatTimelineDate(release.releaseDate, locale)});
        return <span key={release.id} className="timeline-release-marker" data-released={release.released} tabIndex={0}
          aria-label={label} title={label} style={{left: x, top: y + timelineTrackHeight / 2}}>
          <Icon name="flag" /><span className="timeline-release-tooltip"><span dir={direction}>{label}</span></span>
        </span>;
      })}
      {todayX !== null && <div className="timeline-today" style={{left: todayX}}
        aria-label={todayLabel}>
        <span dir={direction}>{t('timeline.chart.today')}</span>
      </div>}
      {layout.rows.map(item => <div key={item.row.id} className="timeline-plot-row" data-issue-key={item.row.key}
        data-timeline-row={item.row.id} data-epic={item.row.epic} data-start-date={item.dates?.startDate} data-due-date={item.dates?.dueDate}
        style={{top: item.y, height: timelineRowHeight}}>
        <ScheduleBar item={item} props={props} dayWidth={layout.dayWidth} />
      </div>)}
      <DependencyLines layout={layout} onSelect={props.onDependency} />
    </div>
  </div>;
}
