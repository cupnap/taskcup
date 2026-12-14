import {z} from 'zod';

import {supportedLocales} from './locale-tags';

export {localeDirection, matchLocale, supportedLocales, type AppLocale} from './locale-tags';
export const localeSchema = z.enum(supportedLocales);

export function localizedDateTimeFormat(locale: string, options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const format = /^fa(?:-|$)/i.test(locale)
    ? {...options, calendar: 'gregory'}
    : options;
  return new Intl.DateTimeFormat(locale, format);
}
