import {matchLocale, type AppLocale} from '@taskcup/shared';

export function browserLanguage(): AppLocale {
  for (const preferred of navigator.languages?.length ? navigator.languages : [navigator.language]) {
    const locale = matchLocale(preferred);
    if (locale) return locale;
  }
  return 'en';
}
