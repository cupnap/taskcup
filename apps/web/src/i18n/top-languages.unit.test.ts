import {createNumericDateFormat, createRegionalFormatters, supportedLocales} from '@taskcup/shared';
import {expect, it, vi} from 'vitest';
import {providerLocale} from '../../../api/src/modules/chat/locale';
import {createRelativeDayFormatter} from './relative-days';
import {browserLanguage} from './browser-language';

it('ships the fifteen languages in release order', () => {
  expect(supportedLocales).toEqual(['en', 'es', 'de', 'ja', 'fr', 'pt-BR', 'ru', 'it', 'nl', 'pl', 'tr', 'id', 'zh-CN', 'fa', 'cs']);
});

it('matches browser and chat language tags and defaults unsupported browsers to English', () => {
  for (const [tag, locale] of [
    ['en-AU', 'en'], ['pt-AO', 'pt-BR'], ['zh-HK', 'zh-CN'],
    ['zh-Hant', 'zh-CN'], ['in', 'id'], ['fa-AF', 'fa'], ['prs', 'fa'], ['es-ES', 'es'], ['sw', undefined],
  ] as const) {
    vi.stubGlobal('navigator', {languages: [tag]});
    try {
      expect.soft(providerLocale(tag), tag).toBe(locale);
      expect.soft(browserLanguage(), tag).toBe(locale ?? 'en');
    } finally {
      vi.unstubAllGlobals();
    }
  }
});

it('formats Persian dates and times with the Gregorian calendar and preserves ASCII ISO dates', () => {
  const instant = new Date('2026-12-07T21:30:00Z');
  const formats = createRegionalFormatters('fa', 'UTC');
  expect.soft(formats.date(instant)).toMatch(/۲۰۲۶/u);
  expect.soft(formats.dateOnly(instant)).toMatch(/۲۰۲۶/u);
  expect.soft(formats.date(instant)).not.toMatch(/[0-9]/u);
  expect.soft(createNumericDateFormat('fa', 'UTC', 'ymd').format(instant)).toBe('۲۰۲۶/۱۲/۰۷');
  expect.soft(createNumericDateFormat('fa', 'UTC', 'iso').format(instant)).toBe('2026-12-07');;
  const custom = createRegionalFormatters('fa', 'UTC', {
    dateFormat: 'locale', hourCycle: 'locale', firstDayOfWeek: 'locale', dateTimePattern: 'yyyy-MM-dd HH:m:s',
  });
  expect(custom.date('0097-12-07T21:03:09Z')).toBe('۰۰۹۷-۱۲-۰۷ ۲۱:۳:۹');
});

it('formats Persian relative days with Persian digits', () => {
  expect(createRelativeDayFormatter('fa', 'auto')(9)).toBe('۹ روز دیگر');
});

it('keeps Persian timestamps in ASCII when the ISO date format is selected', () => {
  const format = createRegionalFormatters('fa', 'UTC', {
    dateFormat: 'iso', hourCycle: 'h23', firstDayOfWeek: 'locale',
  });
  expect(format.date('2026-12-07T21:30:00Z')).toBe('2026-12-07 21:30');
});
