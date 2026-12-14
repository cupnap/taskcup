import {weekStartFor, type ScheduleDatePatch, type ScheduleEntry} from '@taskcup/shared';
import {dateValue} from '../../ui/calendar-value';
import type {Locale} from '../../i18n';

const dayMs = 86_400_000;
export const shiftDate = (day: string, shift: number) => dateValue(new Date(Date.parse(day) + shift * dayMs));
export const monthOf = (day: string) => day.slice(0, 7) + '-01';

export function shiftMonth(month: string, shift: number) {
  const date = new Date(month);
  date.setUTCMonth(date.getUTCMonth() + shift);
  return dateValue(date);
}

export function monthWeeks(month: string, locale: Locale, firstDay = weekStartFor(locale)) {
  const weekday = new Date(month).getUTCDay();
  const first = shiftDate(month, -((weekday + 7 - firstDay) % 7));
  const nextMonth = shiftMonth(month, 1);
  const weeks: string[][] = [];
  for (let start = first; start < nextMonth; start = shiftDate(start, 7))
    weeks.push(Array.from({length: 7}, (_, day) => shiftDate(start, day)));
  return weeks;
}

export function firstDate(issue: Pick<ScheduleEntry, 'startDate' | 'dueDate'>) {
  if (!issue.dueDate) return undefined;
  return issue.startDate && issue.startDate < issue.dueDate ? issue.startDate : issue.dueDate;
}

export function coversDate(issue: ScheduleEntry, date: string) {
  const first = firstDate(issue);
  return first !== undefined && issue.dueDate !== null && first <= date && issue.dueDate >= date;
}

export type DragPart = 'move' | 'start' | 'due';
export function datePatch(issue: Pick<ScheduleEntry, 'startDate' | 'dueDate'>, part: DragPart, target: string): ScheduleDatePatch | undefined {
  const {startDate, dueDate} = issue;
  if (part === 'start')
    return dueDate && target <= dueDate && target !== startDate ? {startDate: target} : undefined;
  if (part === 'due' || !dueDate)
    return (!startDate || target >= startDate) && target !== dueDate ? {dueDate: target} : undefined;
  if (dueDate === target) return undefined;
  const delta = (Date.parse(target) - Date.parse(dueDate)) / dayMs;
  if (!startDate) return {dueDate: target};
  const newStart = startDate <= dueDate ? shiftDate(startDate, delta) : target;
  return /^\d{4}-\d{2}-\d{2}$/.test(newStart) && !newStart.startsWith('0000')
    ? {dueDate: target, startDate: newStart} : undefined;
}

type Lane = {issue: ScheduleEntry; start: number; end: number; row: number};
export function weekLanes(days: readonly string[], items: readonly ScheduleEntry[]) {
  const first = days[0]!;
  const last = days.at(-1)!;
  const segments = items.flatMap(issue => {
    const start = firstDate(issue);
    const end = issue.dueDate;
    return start && end && start <= last && end >= first
      ? [{issue, start: start <= first ? 0 : days.indexOf(start), end: end >= last ? 6 : days.indexOf(end)}]
      : [];
  }).sort((a, b) => a.start - b.start || b.end - a.end || a.issue.key.localeCompare(b.issue.key, 'en', {numeric: true}));
  const rows: number[] = [];
  return segments.map((segment): Lane => {
    const free = rows.findIndex(end => end < segment.start);
    const row = free < 0 ? rows.length : free;
    rows[row] = segment.end;
    return {...segment, row};
  });
}
