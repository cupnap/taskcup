import {expect, test} from 'vitest';
import {calendarDay, clockValue, instantAt, zonedDateTime} from './DateTimeInput';

test('date and time editors parse interface locale and round-trip the profile time zone', () => {
  expect(calendarDay('7.12.2026', 'ru')).toBe('2026-12-07');
  expect(calendarDay('12/7/2026', 'en')).toBe('2026-12-07');
  expect(calendarDay('31.11.2026', 'ru')).toBeNull();
  expect(calendarDay('0000-01-01', 'en')).toBeNull();
  expect(clockValue('9:30 PM', 'en')).toBe('21:30');
  expect(clockValue('9:30', 'ru')).toBe('09:30');
  expect(clockValue('24:05', 'ru')).toBeNull();
  expect(zonedDateTime('2026-11-29T02:30:00Z', 'Europe/Athens')).toEqual({day: '2026-11-29', time: '04:30'});
  expect(instantAt('2026-03-29', '03:30', 'Europe/Athens')).toBeNull();
  expect(instantAt('2026-10-25', '03:30', 'Europe/Athens')).toBe('2026-10-25T00:30:00.000Z');
});
