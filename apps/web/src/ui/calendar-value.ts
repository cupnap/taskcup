import {localizedDateTimeFormat, createNumericDateFormat, defaultRegionalFormats, timeOptions, type RegionalFormats} from '@taskcup/shared';

import {asciiDigits} from './number-input';

export type DateFieldKind = 'date' | 'datetime' | 'time';

const isoDate = /^\d{4}-\d{2}-\d{2}/;
const civilTime = /^(?<hour>\d{1,2}):(?<minute>\d{2})(?<seconds>:\d{2}(?:\.\d{1,3})?)?(?:\s*(?<period>am|pm))?$/i;
const subMinute = /^:\d{2}(?:\.\d{1,3})?/;
const numericParts: Partial<Record<Intl.DateTimeFormatPartTypes, RegExp>> = {
  year: /^\d{4}/,
  month: /^\d{1,2}/,
  day: /^\d{1,2}/,
  hour: /^\d{1,2}/,
  minute: /^\d{2}/,
};
const pad = (part: number | string) => String(part).padStart(2, '0');
const dateSample = new Date('2026-11-22T00:00:00Z');
const morning = new Date('2000-01-01T09:30:00Z');
const evening = new Date('2000-01-01T21:30:00Z');

export function dateValue(date: Date) {
  return date.toISOString().slice(0, 10);
}

function validDate(value: string) {
  if (value.length !== 10 || !isoDate.test(value) || value.startsWith('0000')) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && dateValue(date) === value;
}

type Captures = {[label: string]: string};

function readParts(parts: Intl.DateTimeFormatPart[], input: string) {
  const fields: Captures = {};
  let rest = input;
  for (const {type, value} of parts) {
    const number = numericParts[type];
    if (!number) {
      if (!rest.startsWith(value)) return undefined;
      rest = rest.slice(value.length);
      continue;
    }
    const match = number.exec(rest)?.[0];
    if (!match) return undefined;
    fields[type] = match;
    rest = rest.slice(match.length);
    if (type === 'minute') {
      const seconds = subMinute.exec(rest)?.[0];
      if (seconds) {
        fields.seconds = seconds;
        rest = rest.slice(seconds.length);
      }
    }
  }
  return {fields, rest};
}

function createCalendarFormat(locale: string, dateFormat: RegionalFormats['dateFormat'], hourCycle: RegionalFormats['hourCycle']) {
  const clock = localizedDateTimeFormat(locale, {
    hour: '2-digit', minute: '2-digit', timeZone: 'UTC', ...timeOptions(hourCycle),
    ...(dateFormat === 'iso' && {numberingSystem: 'latn'}),
  });
  const {hourCycle: hourDisplay, numberingSystem} = clock.resolvedOptions();
  const numeral = new Intl.NumberFormat(locale, {numberingSystem, useGrouping: false});
  const digits = Array.from({length: 10}, (_, digit) => numeral.format(digit));
  const digitLookup = new Map(digits.map((digit, index) => [digit, String(index)]));
  const normalize = (value: string) => Array.from(asciiDigits(value)).map(char => digitLookup.get(char) ?? char).join('')
    .replace(/[\u061c\u200e\u200f]/g, '').replace(/\s+/gu, ' ').toLocaleLowerCase(locale);
  const normalizeParts = (parts: Intl.DateTimeFormatPart[]) =>
    parts.map(({type, value}) => ({type, value: normalize(value)}));
  const dateDisplay = createNumericDateFormat(locale, 'UTC', dateFormat);
  const dateParts = normalizeParts(dateDisplay.formatToParts(dateSample));
  const twelveHours = hourDisplay === 'h12' || hourDisplay === 'h11';

  const dayPeriods = [{sample: morning, period: twelveHours ? 'am' : undefined}];
  if (twelveHours) dayPeriods.push({sample: evening, period: 'pm'});
  const clockParts = dayPeriods.map(({sample, period}) => ({parts: normalizeParts(clock.formatToParts(sample)), period}));

  function readTime(parts: Captures, period: string | undefined, localized: boolean) {
    const hours = Number(parts.hour);
    const seconds = parts.seconds ?? '';
    if (Number(parts.minute) > 59 || Number(seconds.slice(1, 3)) > 59) return undefined;
    if (!period) {
      // The h24 locale cycle displays midnight as 24. ISO form values keep a midnight hour of 00.
      const hour = localized && hourDisplay === 'h24' && hours === 24 ? 0 : hours;
      return hour <= 23 ? pad(hour) + ':' + parts.minute + seconds : undefined;
    }
    const zeroBased = localized && hourDisplay === 'h11';
    if (!twelveHours || hours < (zeroBased ? 0 : 1) || hours > (zeroBased ? 11 : 12)) return undefined;
    return pad(hours % 12 + (period === 'pm' ? 12 : 0)) + ':' + parts.minute + seconds;
  }

  return {
    normalize, dateDisplay,
    readDate(value: string) {
      const iso = isoDate.exec(value)?.[0];
      if (iso && validDate(iso) && (value.length === iso.length || /^[ t]/.test(value.slice(iso.length)))) {
        return {date: iso, rest: value.slice(iso.length)};
      }
      const match = readParts(dateParts, value);
      if (!match) return undefined;
      const {fields, rest} = match;
      const date = fields.year + '-' + pad(fields.month!) + '-' + pad(fields.day!);
      return validDate(date) ? {date, rest} : undefined;
    },
    parseTime(value: string) {
      for (const {parts, period} of clockParts) {
        const match = readParts(parts, value);
        const parsed = match?.rest === '' && readTime(match.fields, period, true);
        if (parsed) return parsed;
      }
      const plain = civilTime.exec(value)?.groups;
      return plain && readTime(plain, plain.period?.toLowerCase(), false);
    },
    formatTime(value: string) {
      const parts = civilTime.exec(value)?.groups;
      if (!parts) return value;
      const sample = new Date('2000-01-01T' + pad(parts.hour!) + ':' + parts.minute + ':00Z');
      if (!Number.isFinite(+sample)) return value;
      const seconds = (parts.seconds ?? '').replace(/^:00(?:\.0+)?$/, '').replace(/\.0+$/, '');
      const precision = seconds.replace(/\d/g, digit => digits[Number(digit)]!);
      return clock.formatToParts(sample).map(part => part.type === 'minute' ? part.value + precision : part.value).join('');
    },
  };
}

const formatters = new Map<string, ReturnType<typeof createCalendarFormat>>();
function calendarFormat(locale: string, formats: RegionalFormats) {
  const {dateFormat, hourCycle} = formats;
  const key = locale + ':' + dateFormat + ':' + hourCycle;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = createCalendarFormat(locale, dateFormat, hourCycle);
    formatters.set(key, formatter);
  }
  return formatter;
}

/** An empty string is a cleared field. Undefined means the input is incomplete or invalid. */
export function parseCalendarInput(input: string, kind: DateFieldKind, locale: string, formats = defaultRegionalFormats) {
  const formatter = calendarFormat(locale, formats);
  const value = formatter.normalize(input).trim();
  if (!value) return '';
  if (kind === 'time') return formatter.parseTime(value);
  const match = formatter.readDate(value);
  if (!match) return undefined;
  if (kind === 'date') return match.rest === '' ? match.date : undefined;
  const rest = /^[ t]+(.+)$/.exec(match.rest)?.[1];
  const time = rest && formatter.parseTime(rest);
  return time ? match.date + 'T' + time : undefined;
}

export function formatCalendarInput(value: string, kind: DateFieldKind, locale: string, formats = defaultRegionalFormats) {
  if (!value) return '';
  const formatter = calendarFormat(locale, formats);
  if (kind === 'time') return formatter.formatTime(value);
  const [date, time] = value.split('T');
  if (!date || !validDate(date)) return value;
  const day = formatter.dateDisplay.format(new Date(date));
  return kind === 'datetime' && time ? day + ' ' + formatter.formatTime(time) : day;
}
