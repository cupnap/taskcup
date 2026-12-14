import {localizedDateTimeFormat, createNumericDateFormat, createRegionalFormatters, type RegionalFormats} from '@taskcup/shared';

export function defaultReportRange(timeZone: string, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en', {
    year: 'numeric', month: '2-digit', day: '2-digit', timeZone,
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value;
  const to = [part('year'), part('month'), part('day')].join('-');
  const first = new Date(to);
  first.setUTCDate(first.getUTCDate() - 29);
  return { from: first.toISOString().slice(0, 10), to };
}

export function reportDateFormat(locale: string, timeZone: string, formats: RegionalFormats) {
  const {date, dateOnly} = createRegionalFormatters(locale, timeZone, formats);
  if (formats.dateFormat !== 'locale') {
    const zonedDay = createNumericDateFormat(locale, timeZone, formats.dateFormat);
    return {day: dateOnly, shortDay: dateOnly, timestamp: date, shortTimestamp: (value: string) => zonedDay.format(new Date(value))};
  }
  const calendarShort = localizedDateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const timestampShort = localizedDateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone });
  return {
    day: dateOnly,
    shortDay: (value: string) => calendarShort.format(new Date(value)),
    timestamp: date,
    shortTimestamp: (value: string) => timestampShort.format(new Date(value)),
  };
}
