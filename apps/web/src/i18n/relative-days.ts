import {localizedDateTimeFormat} from '@taskcup/shared';

export function createRelativeDayFormatter(locale: string, numeric: 'auto' | 'always') {
  const {numberingSystem} = localizedDateTimeFormat(locale).resolvedOptions();
  const formatter = new Intl.RelativeTimeFormat(new Intl.Locale(locale, {numberingSystem}).toString(), {numeric});
  return (days: number) => formatter.format(days, 'day');
}
