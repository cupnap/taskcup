import {localizedDateTimeFormat} from './locale';
import type {RegionalFormats} from './schemas';
import {createDatePattern} from './date-pattern';

type DatePart = 'day' | 'month' | 'year';
const dateOrders = {
  iso: ['year', 'month', 'day'],
  dmy: ['day', 'month', 'year'],
  mdy: ['month', 'day', 'year'],
  ymd: ['year', 'month', 'day'],
} as const satisfies Record<Exclude<RegionalFormats['dateFormat'], 'locale'>, readonly DatePart[]>;

export function timeOptions(hourCycle: RegionalFormats['hourCycle']): Intl.DateTimeFormatOptions {
  return hourCycle === 'locale' ? {} : {hourCycle};
}

export function createNumericDateFormat(locale: string, timeZone: string, format: RegionalFormats['dateFormat']) {
  const iso = format === 'iso';
  const formatter = localizedDateTimeFormat(locale, {
    calendar: 'gregory', ...(iso && {numberingSystem: 'latn'}),
    day: '2-digit', month: '2-digit', year: 'numeric', timeZone,
  });
  const zero = new Intl.NumberFormat(locale, {numberingSystem: formatter.resolvedOptions().numberingSystem}).format(0);
  const formatToParts = (value: Date) => {
    const parts = formatter.formatToParts(value);
    const yearPart = parts.find(part => part.type === 'year')!;
    yearPart.value = zero.repeat(Math.max(0, 4 - Array.from(yearPart.value).length)) + yearPart.value;
    return order(parts);
  };
  function order(parts: Intl.DateTimeFormatPart[]): Intl.DateTimeFormatPart[] {
    if (format === 'locale') return parts;
    return dateOrders[format].flatMap<Intl.DateTimeFormatPart>((type, index) => {
      const part = parts.find(part => part.type === type)!;
      return index ? [{type: 'literal', value: iso ? '-' : '/'}, part] : [part];
    });
  }
  return {formatToParts, format: (value: Date) => formatToParts(value).map(part => part.value).join('')};
}

export function createRegionalFormatters(locale: string, timeZone = 'UTC', formats?: RegionalFormats) {
  const medium: Intl.DateTimeFormatOptions = {dateStyle: 'medium', calendar: 'gregory'};
  const dateFormat = formats?.dateFormat ?? 'locale';
  const clockOptions = timeOptions(formats?.hourCycle ?? 'locale');
  const dateDisplay = dateFormat === 'locale'
    ? localizedDateTimeFormat(locale, {...medium, timeZone: 'UTC'})
    : createNumericDateFormat(locale, 'UTC', dateFormat);
  const timestampOptions = {timeZone, timeStyle: 'short', ...clockOptions,
    ...(dateFormat === 'iso' && {numberingSystem: 'latn'}),
  } as const;
  const defaultTimestamp = dateFormat === 'locale'
    ? localizedDateTimeFormat(locale, {...medium, ...timestampOptions}).format
    : displayDateAndTime(locale, timeZone, dateFormat, timestampOptions);
  const customDate = createDatePattern(locale, 'UTC', formats?.datePattern);
  const zonedDate = createDatePattern(locale, timeZone, formats?.datePattern);
  const customTime = createDatePattern(locale, timeZone, formats?.timePattern);
  const customTimestamp = createDatePattern(locale, timeZone, formats?.dateTimePattern);
  let timestamp = customTimestamp ?? defaultTimestamp;
  if (!customTimestamp && (zonedDate || customTime)) {
    const day = zonedDate ?? (dateFormat === 'locale'
      ? localizedDateTimeFormat(locale, {...medium, timeZone}).format
      : createNumericDateFormat(locale, timeZone, dateFormat).format);
    const time = customTime ?? localizedDateTimeFormat(locale, timestampOptions).format;
    timestamp = value => day(value) + ' ' + time(value);
  }

  function withDate(value: string | Date, format: (instant: Date) => string) {
    const instant = new Date(value);
    return Number.isFinite(+instant) ? format(instant) : '';
  }
  return {
    date: (value: string | Date) => withDate(value, timestamp),
    dateOnly: (value: string | Date) => withDate(value, customDate ?? (instant => dateDisplay.format(instant))),
  };
}

function displayDateAndTime(locale: string, timeZone: string, format: RegionalFormats['dateFormat'], options: Intl.DateTimeFormatOptions) {
  const day = createNumericDateFormat(locale, timeZone, format);
  const clock = localizedDateTimeFormat(locale, options);
  return (value: Date) => day.format(value) + ' ' + clock.format(value);
}
