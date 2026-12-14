import {localizedDateTimeFormat} from '@taskcup/shared';
import {parseCalendarInput} from './calendar-value';
import {DateInput} from './DateInput';

export function formatCalendarDay(day: string, locale: string, options?: Intl.DateTimeFormatOptions) {
  return localizedDateTimeFormat(locale, {
    year: 'numeric', month: '2-digit', day: '2-digit', ...options, timeZone: 'UTC',
  }).format(new Date(day + 'T12:00:00Z'));
}

export function calendarDay(value: FormDataEntryValue | null, locale: string) {
  return typeof value === 'string' ? parseCalendarInput(value, 'date', locale) || null : null;
}

function zonedParts(instant: Date, zone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant);
  const part = (name: Intl.DateTimeFormatPartTypes) => parts.find(({type}) => type === name)!.value;
  return {day: part('year').padStart(4, '0') + '-' + part('month') + '-' + part('day'), time: part('hour') + ':' + part('minute')};
}

export function zonedDateTime(instant: string, zone: string) {
  return zonedParts(new Date(instant), zone);
}

export function instantAt(day: string, time: FormDataEntryValue | null, zone: string) {
  if (typeof time !== 'string' || !/^\d{1,2}:\d{2}$/.test(time.trim())) return null;
  const key = time.trim().padStart(5, '0');
  if (key > '23:59' || key.slice(3) > '59') return null;
  const local = Date.parse(day + 'T' + key + ':00Z');
  if (!Number.isFinite(local)) return null;
  // The two adjacent offsets cover the shortened and repeated hours of a zone transition.
  for (const shift of [-86_400_000, 86_400_000]) {
    const probe = local + shift;
    const parts = zonedParts(new Date(probe), zone);
    const offset = Date.parse(parts.day + 'T' + parts.time + ':00Z') - probe;
    const instant = new Date(local - offset);
    const roundTrip = zonedParts(instant, zone);
    if (roundTrip.day === day && roundTrip.time === key) return instant.toISOString();
  }
  return null;
}

export function CalendarInput({label, name, day, initialFocus}: {
  label: string; name: string; day: string; initialFocus?: boolean;
}) {
  return <DateInput label={label} name={name} defaultValue={day} required autoFocus={initialFocus} />;
}

export function clockValue(value: FormDataEntryValue | null, locale: string) {
  if (typeof value !== 'string') return null;
  const parsed = parseCalendarInput(value, 'time', locale);
  return parsed?.length === 5 ? parsed : null;
}

export function ClockInput({label, name, clock}: {
  label: string; name: string; clock: string;
}) {
  return <DateInput label={label} kind="time" name={name} defaultValue={clock} required />;
}
