import {analyticsExportText, type AppLocale} from '@taskcup/shared';

export function analyticsText(language: AppLocale, key: string): string {
  return analyticsExportText(language, key) ?? key;
}
