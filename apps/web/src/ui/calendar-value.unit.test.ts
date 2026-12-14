import {expect, it} from 'vitest';
import {supportedLocales} from '@taskcup/shared';
import {formatCalendarInput, parseCalendarInput} from './calendar-value';

it('round trips localized long years, local digits and am/pm order', () => {
  const timestamp = '0097-12-07T21:30:09.125';
  for (const locale of supportedLocales) {
    const formatted = formatCalendarInput(timestamp, 'datetime', locale);
    expect(parseCalendarInput(formatted, 'datetime', locale), locale + ': ' + formatted).toBe(timestamp);
  }
});

it('supports explicit date order and hour cycle without changing the submitted ISO value', () => {
  const formats = {dateFormat: 'dmy', hourCycle: 'h23', firstDayOfWeek: 6} as const;
  expect(formatCalendarInput('2026-12-07T21:30', 'datetime', 'en', formats)).toBe('07/12/2026 21:30');
  expect(parseCalendarInput('7/12/2026 21:30', 'datetime', 'en', formats)).toBe('2026-12-07T21:30');
  expect(parseCalendarInput('2026-12-07T21:30', 'datetime', 'en', formats)).toBe('2026-12-07T21:30');
  expect(parseCalendarInput('7/12/202621:30', 'datetime', 'en', formats)).toBeUndefined();
  expect(parseCalendarInput('7/12/2026 21:30:01.1234', 'datetime', 'en', formats)).toBeUndefined();
  expect(parseCalendarInput('29/02/2025', 'date', 'en', formats)).toBeUndefined();
  expect(formatCalendarInput('2026-12-07', 'date', 'fa', {...formats, dateFormat: 'iso'})).toBe('2026-12-07');
  const iso = {...formats, dateFormat: 'iso'} as const;
  expect(formatCalendarInput('2026-12-07T21:30', 'datetime', 'fa', iso)).toBe('2026-12-07 21:30');
  expect(parseCalendarInput('۲۰۲۶-۱۲-۰۷ ۲۱:۳۰', 'datetime', 'fa', iso)).toBe('2026-12-07T21:30');
});

it('keeps Persian date fields Gregorian and accepts Persian and ASCII digits, including fractional seconds', () => {
  const value = '2026-12-07T21:30:09.125';
  const formats = {dateFormat: 'dmy', hourCycle: 'h23', firstDayOfWeek: 6} as const;
  const display = formatCalendarInput(value, 'datetime', 'fa', formats);
  expect.soft(display).toBe('۰۷/۱۲/۲۰۲۶ ۲۱:۳۰:۰۹.۱۲۵');
  expect.soft(parseCalendarInput('۰۷/12/۲۰۲۶ ۲۱:30:۰۹.125', 'datetime', 'fa', formats)).toBe(value);
  expect.soft(parseCalendarInput('07/12/2026 21:30:09.125', 'datetime', 'fa', formats)).toBe(value);
  expect(parseCalendarInput(display, 'datetime', 'fa', formats)).toBe(value);
});
