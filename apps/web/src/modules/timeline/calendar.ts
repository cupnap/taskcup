import {localizedDateTimeFormat} from '@taskcup/shared';
import type {TimelineRow, TimelineSettings, TimelineSnapshot} from '@taskcup/shared';
import type {Locale} from '../../i18n';

export type TimelineScale = 'weeks' | 'months' | 'quarters';
type Sprint = TimelineSnapshot['sprints'][number];
type Release = TimelineSnapshot['releases'][number];
type Dependency = TimelineSnapshot['dependencies'][number];
export type TimelineDates = {startDate: string | null; dueDate: string | null};
export type TimelineSpan = {x: number; width: number};

const dayMs = 86_400_000;
const firstDay = '0001-01-01';
const lastDay = '9999-12-31';
const timestamp = (day: string) => Date.parse(day + 'T00:00:00Z');
const minTimestamp = timestamp(firstDay);
const maxTimestamp = timestamp(lastDay);
const isoDay = (value: number) =>
  new Date(Math.max(minTimestamp, Math.min(maxTimestamp, value))).toISOString().slice(0, 10);

export const addTimelineDays = (day: string, amount: number) => isoDay(timestamp(day) + amount * dayMs);
export const timelineDaysBetween = (start: string, end: string) => (timestamp(end) - timestamp(start)) / dayMs;
export const timelineToday = (now = new Date()) => now.toISOString().slice(0, 10);

function startOfPeriod(date: string, scale: TimelineScale) {
  const current = new Date(timestamp(date));
  if (scale === 'weeks') return addTimelineDays(date, -((current.getUTCDay() + 6) % 7));
  const month = current.getUTCMonth();
  current.setUTCMonth(scale === 'quarters' ? month - month % 3 : month, 1);
  return isoDay(current.getTime());
}

function shiftPeriod(start: string, scale: TimelineScale, amount: number) {
  if (scale === 'weeks') return addTimelineDays(start, 7 * amount);
  const date = new Date(timestamp(start));
  date.setUTCMonth(date.getUTCMonth() + amount * (scale === 'quarters' ? 3 : 1), 1);
  return isoDay(date.getTime());
}

const periods = {weeks: 6, months: 5, quarters: 5} as const;
const dayWidths = {weeks: 24, months: 7, quarters: 2.3} as const;
export const timelineDefaultDuration = {weeks: 7, months: 14, quarters: 30} as const;

export function timelineWindow(anchor: string, scale: TimelineScale) {
  const start = shiftPeriod(startOfPeriod(anchor, scale), scale, scale === 'weeks' ? -2 : -1);
  const boundary = shiftPeriod(start, scale, periods[scale]);
  const end = boundary === lastDay ? lastDay : addTimelineDays(boundary, -1);
  return {start, end, days: timelineDaysBetween(start, end) + 1};
}

export function shiftTimelineWindow(anchor: string, scale: TimelineScale, direction: -1 | 1) {
  return shiftPeriod(startOfPeriod(anchor, scale), scale, direction * (periods[scale] - 1));
}

export const formatTimelineDate = (day: string, locale: Locale) =>
  localizedDateTimeFormat(locale, {dateStyle: 'medium', timeZone: 'UTC'}).format(timestamp(day));

export type QuarterLabel = (fields: {quarter: string; year: string}) => string;

export function formatTimelineTick(day: string, scale: TimelineScale, locale: Locale, labelQuarter: QuarterLabel) {
  const date = new Date(timestamp(day));
  if (scale === 'quarters') {
    const quarter = 1 + Math.floor(date.getUTCMonth() / 3);
    const {numberingSystem} = localizedDateTimeFormat(locale).resolvedOptions();
    const number = new Intl.NumberFormat(locale, {numberingSystem, useGrouping: false});
    return labelQuarter({quarter: number.format(quarter), year: number.format(date.getUTCFullYear())});
  }
  return localizedDateTimeFormat(locale, {
    ...(scale === 'weeks' ? {day: 'numeric', month: 'short'} : {month: 'long', year: 'numeric'}),
    timeZone: 'UTC',
  }).format(date);
}

export const timelineHeaderHeight = 44;
export const timelineRowHeight = 44;
export const timelineTrackHeight = 32;

export type TimelineChartRow = Omit<TimelineRow, 'version' | 'number'> & {
  group?: {id: string; label: string};
  barColor?: string;
  badge?: string;
  draft?: boolean;
};

export type TimelineLayoutInput<Row extends TimelineChartRow = TimelineChartRow> = {
  rows: readonly Row[];
  dependencies: readonly Dependency[];
  sprints: readonly Sprint[];
  releases: readonly Release[];
  start: string;
  days: number;
  scale: TimelineScale;
  today: string;
  collapsed?: ReadonlySet<string>;
  showProgress?: boolean;
  showDependencies?: boolean;
  showSprintLanes?: boolean;
  showReleases?: boolean;
  scheduleBySprint?: boolean;
  childScheduling?: TimelineSettings['childScheduling'];
  fitWidth?: number;
};
type Scheduled = {startDate: string; dueDate: string};
export type PositionedTimelineRow<Row extends TimelineChartRow = TimelineChartRow> = {
  row: Row;
  y: number;
  depth: number;
  hasChildren: boolean;
  bar: TimelineSpan | null;
  dates: Scheduled | null;
  fromSprint: boolean;
};

function groupRows<Row extends TimelineChartRow>(rows: readonly Row[]) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const children = new Map<string, Row[]>();
  const roots: Row[] = [];
  for (const row of rows) {
    if (row.parentId && row.id !== row.parentId && byId.has(row.parentId)) {
      const siblings = children.get(row.parentId);
      if (siblings) siblings.push(row);
      else children.set(row.parentId, [row]);
    } else roots.push(row);
  }
  return {byId, children, roots};
}

function effectiveDates(row: TimelineChartRow, sprint: TimelineRow['sprintDates'] | undefined): Scheduled | null {
  const startDate = sprint?.startDate ?? row.startDate ?? row.rolledUpStart;
  const dueDate = sprint?.endDate ?? row.dueDate ?? row.rolledUpEnd;
  if (startDate === null && dueDate === null) return null;
  const start = startDate ?? dueDate!;
  const end = dueDate ?? start;
  return {startDate: start, dueDate: end < start ? start : end};
}

type Point = [x: number, y: number];
function routeDependency(source: PositionedTimelineRow, target: PositionedTimelineRow, width: number): Point[] {
  const fromY = source.y + timelineRowHeight / 2;
  const toY = target.y + timelineRowHeight / 2;
  const fromX = Math.min(width - 4, source.bar!.x + source.bar!.width);
  const toX = Math.max(4, target.bar!.x);
  if (fromX + 18 < toX) {
    const middle = (fromX + toX) / 2;
    return [[fromX, fromY], [middle, fromY], [middle, toY], [toX, toY]];
  }
  const clearance = 9;
  const lane = source.y + (fromY < toY ? timelineRowHeight - 2 : 2);
  return [[fromX, fromY], [fromX + clearance, fromY], [fromX + clearance, lane],
    [toX - clearance, lane], [toX - clearance, toY], [toX, toY]];
}

export function buildTimelineLayout<Row extends TimelineChartRow>(input: TimelineLayoutInput<Row>) {
  const {scale, start, today, days} = input;
  const dayWidth = input.fitWidth ? input.fitWidth / days : dayWidths[scale];
  const width = days * dayWidth;
  const x = (date: string) => timelineDaysBetween(start, date) * dayWidth;
  const span = (startDate: string, dueDate: string): TimelineSpan | null => {
    const left = Math.max(0, x(startDate));
    const right = Math.min(width, x(dueDate) + dayWidth);
    return right > left ? {x: left, width: right - left} : null;
  };
  const ticks: {date: string; x: number; width: number}[] = [];
  const tickStep = input.fitWidth ? Math.max(1, Math.ceil(days / 700)) : 1;
  for (let date = startOfPeriod(start, scale); x(date) < width;) {
    const left = Math.max(0, x(date));
    const next = shiftPeriod(date, scale, tickStep);
    const right = next > date ? Math.min(width, x(next)) : width;
    if (right > left) ticks.push({date, x: left, width: right - left});
    if (next <= date) break;
    date = next;
  }

  let y = timelineHeaderHeight;
  const sprints = input.showSprintLanes === false ? [] : input.sprints.flatMap(sprint => {
    const bar = span(sprint.startDate, sprint.endDate);
    if (!bar) return [];
    const lane = {sprint, bar, y};
    y += timelineTrackHeight;
    return [lane];
  });

  // Adjacent markers share a lane if their flags have room.
  const releases: {release: Release; x: number; y: number}[] = [];
  const releaseLanes: number[] = [];
  if (input.showReleases !== false) {
    for (const release of [...input.releases].sort((left, right) => left.releaseDate.localeCompare(right.releaseDate))) {
      const left = x(release.releaseDate) + dayWidth / 2;
      if (left < 0 || left >= width) continue;
      const freeLane = releaseLanes.findIndex(last => last + 26 <= left);
      const lane = freeLane < 0 ? releaseLanes.length : freeLane;
      releaseLanes[lane] = left;
      releases.push({release, x: left, y: y + lane * timelineTrackHeight});
    }
    y += releaseLanes.length * timelineTrackHeight;
  }

  const {byId, children, roots} = groupRows(input.rows);
  const rows: PositionedTimelineRow<Row>[] = [];
  const groups: {id: string; label: string; y: number}[] = [];
  const usesSprintDates = (row: TimelineChartRow) => input.childScheduling !== 'off' &&
    input.scheduleBySprint === true && row.hierarchyLevel === 0 && !!row.sprintDates;
  const datesById = new Map(input.rows.map(row => [row.id, input.childScheduling === 'off' && row.hierarchyLevel === 0
    ? null : effectiveDates(row, usesSprintDates(row) ? row.sprintDates : undefined)]));
  const positioned = new Map<string, PositionedTimelineRow<Row>>();
  const collapsedParent = new Map<string, string>();
  function append(row: Row, depth: number, hiddenBy?: string) {
    const descendants = children.get(row.id) ?? [];
    const dates = datesById.get(row.id) ?? null;
    if (hiddenBy) collapsedParent.set(row.id, hiddenBy);
    else {
      const fromSprint = usesSprintDates(row);
      const entry = {row, y, depth, hasChildren: descendants.length > 0, dates, fromSprint, bar: dates && span(dates.startDate, dates.dueDate)};
      positioned.set(row.id, entry);
      rows.push(entry);
      y += timelineRowHeight;
    }
    for (const child of descendants) append(child, depth + 1, hiddenBy ?? (input.collapsed?.has(row.id) ? row.id : undefined));
  }
  for (const row of roots) {
    if (row.group && groups.at(-1)?.id !== row.group.id) {
      groups.push({...row.group, y});
      y += timelineTrackHeight;
    }
    append(row, 0);
  }

  const dependencies: {dependency: Dependency; conflict: boolean; points: Point[]}[] = [];
  const collapsedDependencies = new Map<string, Dependency[]>();
  if (input.showDependencies !== false) {
    for (const dependency of input.dependencies) {
      const {sourceId, targetId} = dependency;
      if (!byId.has(sourceId) || !byId.has(targetId)) continue;
      const sourceParent = collapsedParent.get(sourceId);
      const targetParent = collapsedParent.get(targetId);
      const sourceDates = datesById.get(sourceId);
      const targetDates = datesById.get(targetId);
      const conflict = sourceDates && targetDates
        ? sourceDates.dueDate >= targetDates.startDate : dependency.conflict;
      for (const id of new Set([sourceParent, targetParent])) {
        if (!id) continue;
        const links = collapsedDependencies.get(id);
        const resolved = {...dependency, conflict};
        if (links) links.push(resolved);
        else collapsedDependencies.set(id, [resolved]);
      }
      const source = positioned.get(sourceParent ?? sourceId);
      const target = positioned.get(targetParent ?? targetId);
      if (source?.bar && target?.bar && source !== target)
        dependencies.push({dependency, conflict, points: routeDependency(source, target, width)});
    }
  }
  const now = x(today) + dayWidth / 2;
  return {width, dayWidth, height: y, todayX: now >= 0 && now < width ? now : null,
    ticks, sprints, releases, rows, groups, dependencies, collapsedDependencies};
}

export type TimelineDragMode = 'move' | 'start' | 'end';
export function shiftedTimelineDates(dates: Scheduled, mode: TimelineDragMode, offset: number): Scheduled {
  const delta = mode === 'move'
    ? Math.max(timelineDaysBetween(dates.startDate, firstDay), Math.min(timelineDaysBetween(dates.dueDate, lastDay), offset))
    : offset;
  const startDate = mode === 'end' ? dates.startDate : addTimelineDays(dates.startDate, delta);
  const dueDate = mode === 'start' ? dates.dueDate : addTimelineDays(dates.dueDate, delta);
  if (startDate <= dueDate) return {startDate, dueDate};
  return mode === 'start' ? {startDate: dueDate, dueDate} : {startDate, dueDate: startDate};
}
