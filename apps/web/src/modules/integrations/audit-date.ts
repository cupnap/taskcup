import {createNumericDateFormat, type RegionalFormats} from '@taskcup/shared';
import type { Locale } from '../../i18n';
import {instantAt} from '../../ui/DateTimeInput';

export function auditDayBoundary(day:string,end:boolean,zone:string) {
  // A zone transition can skip the first or last minutes of a calendar day.
  const direction = end ? -1 : 1;
  for (let minute = end ? 1439 : 0; minute>=0 && minute<1440; minute+=direction) {
    const time = String(Math.floor(minute/60)).padStart(2,'0')+':'+String(minute%60).padStart(2,'0');
    const instant = instantAt(day,time,zone);
    if (instant && /^\d{4}-/.test(instant) && !instant.startsWith('0000-'))
      return end ? new Date(new Date(instant).getTime()+59_999).toISOString().replace(/Z$/,'999Z') : instant;
  }
  return null;
}
import {parseCalendarInput} from '../../ui/calendar-value';

export function auditDateFormat(locale: Locale, regionalFormats: RegionalFormats, labels: {day:string; month:string; year:string}) {
  const parts = createNumericDateFormat(locale, 'UTC', regionalFormats.dateFormat).formatToParts(new Date(Date.UTC(2026,10,28)));
  const placeholder = parts.map(({type,value}) => {
    if (type === 'day' || type === 'month' || type === 'year') return labels[type];
    return value;
  }).join('');
  return {
    placeholder,
    bound(value: string, end: boolean) {
      const iso = parseCalendarInput(value, 'date', locale, regionalFormats);
      if (!iso) return null;
      const [year, month, day] = iso.split('-').map(Number) as [number, number, number];
      const date = new Date(0);
      date.setHours(12,0,0,0);
      date.setFullYear(year,month-1,day);
      if (year < 1 || date.getFullYear() !== year || date.getMonth() !== month-1 || date.getDate() !== day) return null;
      if (end) date.setHours(23,59,59,999);
      else date.setHours(0,0,0,0);
      if (date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) return null;
      return end ? date.toISOString().replace(/Z$/,'999Z') : date.toISOString();
    },
  };
}
