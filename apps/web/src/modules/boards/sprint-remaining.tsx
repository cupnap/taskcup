import { useEffect, useState } from 'react';
import type { BoardCalendar, Sprint } from '@taskcup/shared';
import { useText } from '../../i18n';
import { createRelativeDayFormatter } from '../../i18n/relative-days';

const dayMs = 86_400_000;

export function sprintDaysRemaining(endDate: string | null, timeZone: string, now = new Date()): number | null {
  if (!endDate || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate.startsWith('0000')) return null;
  const end = new Date(endDate);
  if (!Number.isFinite(end.getTime()) || end.toISOString().slice(0, 10) !== endDate || !Number.isFinite(now.getTime())) return null;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit'});
  } catch {
    formatter = new Intl.DateTimeFormat('en-CA', {timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit'});
  }
  const parts = formatter.formatToParts(now);
  const part = (name: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === name)?.value;
  const currentDate = [part('year')?.padStart(4, '0'), part('month'), part('day')].join('-');
  return (end.getTime() - new Date(currentDate).getTime()) / dayMs;
}

export function SprintRemaining({sprint, timeZone, calendar}: {
  sprint?: Sprint; timeZone: string; calendar?: BoardCalendar | null;
}) {
  const {locale, t} = useText();
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  if (!sprint || sprint.status !== 'active') return null;
  const days = sprintDaysRemaining(sprint.endDate, calendar?.timeZone ?? timeZone, now);
  if (days === null || !sprint.endDate) return null;
  const relative = createRelativeDayFormatter(locale, Math.abs(days) <= 1 ? 'auto' : 'always')(days);
  return <time dateTime={sprint.endDate}>{t('boards.sprintEnds', {relative})}</time>;
}
