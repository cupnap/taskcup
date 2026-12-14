import type {AppLocale, RegionalFormats} from './schemas';

// Older JavaScript engines need the CLDR defaults for the supported locales.
const sunday = new Set<AppLocale>(['en', 'id', 'ja', 'pt-BR']);

export function weekStartFor(locale: AppLocale, preference: RegionalFormats['firstDayOfWeek'] = 'locale'): number {
  if (preference !== 'locale') return preference;
  const regional = new Intl.Locale(locale) as Intl.Locale & {
    getWeekInfo?: () => {firstDay: number}; weekInfo?: {firstDay: number};
  };
  const week = regional.getWeekInfo?.() ?? regional.weekInfo;
  if (week) return week.firstDay % 7;
  if (locale === 'fa') return 6;
  return sunday.has(locale) ? 0 : 1;
}
