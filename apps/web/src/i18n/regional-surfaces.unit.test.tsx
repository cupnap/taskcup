import {renderToStaticMarkup} from 'react-dom/server';
import {afterEach, expect, it, vi} from 'vitest';
import {createRegionalFormatters, regionalFormatsSchema} from '@taskcup/shared';
import {VersionDate} from '../modules/releases/version-ui';
import {RegionalTimestamp} from '../ui/RegionalTimestamp';
import {Language} from './index';

it('formats a release date using the selected date order without moving its calendar day', () => {
  const html = renderToStaticMarkup(
    <Language value="ru" timeZone="America/Santiago"
      regionalFormats={{dateFormat: 'iso', hourCycle: 'h23', firstDayOfWeek: 1}}>
      <VersionDate value="2025-01-03" />
    </Language>,
  );
  expect(html).toContain('<time dateTime="2025-01-03">2025-01-03</time>');
});

afterEach(() => vi.useRealTimers());

it('formats configured site patterns in the account zone and keeps date-only values on their civil day', () => {
  const formats = regionalFormatsSchema.parse({
    dateFormat: 'locale', hourCycle: 'locale', firstDayOfWeek: 'locale',
    datePattern: 'dd/MMM/yyyy', dateTimePattern: "yyyy-MM-dd 'at' HH:mm:ss",
  });
  const stockholm = createRegionalFormatters('en', 'Europe/Stockholm', formats);
  expect(stockholm.date('2025-03-29T23:19:07Z')).toBe('2025-03-30 at 00:19:07');
  expect(stockholm.dateOnly('2025-03-29')).toBe('29/Mar/2025');
  expect(regionalFormatsSchema.safeParse({...formats, dateTimePattern: "yyyy-MM-dd 'unclosed"}).success).toBe(false);
  expect(regionalFormatsSchema.safeParse({...formats, dateTimePattern: 'qqqq'}).success).toBe(false);
});

it('shows relative issue dates only for the last week and keeps the configured absolute time on hover', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2025-03-30T00:15:00Z'));
  const recent = '2025-03-29T22:45:00Z';
  const old = '2025-03-14T22:45:00Z';
  const html = renderToStaticMarkup(
    <Language value="en" timeZone="Europe/Stockholm"
      regionalFormats={{dateFormat: 'iso', hourCycle: 'h23', firstDayOfWeek: 1, relativeDates: true}}>
      <RegionalTimestamp value={recent} />
      <RegionalTimestamp value={old} />
    </Language>,
  );
  expect(html).toContain('<time dateTime="' + recent + '" title="2025-03-29 23:45">yesterday</time>');
  expect(html).toContain('<time dateTime="' + old + '">2025-03-14 23:45</time>');
});

it.each([
  ['ru', '2 января 2026', 'январь'],
  ['pl', '2 stycznia 2026', 'styczeń'],
  ['de', '2 Januar 2026', 'Januar'],
  ['cs', '2 ledna 2026', 'leden'],
  ['fa', '۲ ژانویه ۲۰۲۶', 'ژانویه'],
] as const)('uses contextual and standalone month names in %s date patterns', (locale, contextual, standalone) => {
  const civilDate = '2026-01-02';
  for (const [pattern, expected] of [['d MMMM yyyy', contextual], ['MMMM', standalone], ['LLLL', standalone]] as const) {
    const formats = regionalFormatsSchema.parse({
      dateFormat: 'locale', hourCycle: 'locale', firstDayOfWeek: 'locale', datePattern: pattern,
    });
    expect(createRegionalFormatters(locale, 'UTC', formats).dateOnly(civilDate)).toBe(expected);
  }
});
