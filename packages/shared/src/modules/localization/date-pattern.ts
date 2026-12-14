import {localizedDateTimeFormat} from './locale';

const widths: Record<string, number> = {y: 4, M: 5, L: 5, d: 2, E: 5, H: 2, h: 2, m: 2, s: 2, a: 1, z: 4};
const tokens = /''|'(?:[^']|'')*'|([A-Za-z])\1*|[^A-Za-z']+/g;

export function validDatePattern(pattern: string) {
  const parsed = [...pattern.matchAll(tokens)];
  return parsed.map(match => match[0]).join('') === pattern &&
    parsed.some(match => match[1]) &&
    parsed.every(([token, field]) => !field || token.length <= (widths[field] ?? 0));
}

type Part = Intl.DateTimeFormatPartTypes;
function partOptions(field: string, width: number, embedded: boolean): [Part, Intl.DateTimeFormatOptions] {
  const numeric = width === 2 ? '2-digit' : 'numeric';
  const word = width === 5 ? 'narrow' : width === 4 ? 'long' : 'short';
  switch (field) {
    case 'y': return ['year', {year: numeric}];
    case 'M':
    case 'L': return ['month', {month: width < 3 ? numeric : word,
      ...(field === 'M' && embedded && width >= 3 && {day: 'numeric'})}];
    case 'd': return ['day', {day: numeric}];
    case 'E': return ['weekday', {weekday: word}];
    case 'h': return ['hour', {hour: numeric, hourCycle: 'h12'}];
    case 'H': return ['hour', {hour: numeric, hourCycle: 'h23'}];
    case 'm': return ['minute', {hour: 'numeric', minute: '2-digit'}];
    case 's': return ['second', {minute: 'numeric', second: '2-digit'}];
    case 'a': return ['dayPeriod', {hour: 'numeric', hourCycle: 'h12'}];
    default: return ['timeZoneName', {timeZoneName: width === 4 ? 'long' : 'short'}];
  }
}

export function createDatePattern(locale: string, timeZone: string, pattern: string | undefined) {
  if (!pattern || !validDatePattern(pattern)) return;
  const {numberingSystem} = localizedDateTimeFormat(locale).resolvedOptions();
  const zero = new Intl.NumberFormat(locale, {numberingSystem, useGrouping: false}).format(0);
  const parsed = [...pattern.matchAll(tokens)];
  const embedded = parsed.filter(match => match[1]).length > 1;
  const parts = parsed.map(([token, field]) => {
    if (!field) {
      const literal = token.startsWith("'") && token !== "''" ? token.slice(1, -1) : token;
      return () => literal.replaceAll("''", "'");
    }
    const [part, options] = partOptions(field, token.length, embedded);
    const formatter = localizedDateTimeFormat(locale, {calendar: 'gregory', timeZone, ...options});
    const standalone = part === 'month' && options.day
      ? localizedDateTimeFormat(locale, {calendar: 'gregory', timeZone, month: options.month})
      : undefined;
    const namedMonth = options.month === 'short' || options.month === 'long';
    const valueOf = (format: Intl.DateTimeFormat, date: Date, monthOnly: boolean) =>
      // A month-only formatter can put part of the name in a literal (such as 月).
      monthOnly && namedMonth ? format.format(date) :
        format.formatToParts(date).find(candidate => candidate.type === part)?.value ?? '';
    return (date: Date) => {
      const contextual = valueOf(formatter, date, !standalone);
      const value = standalone && /^\p{Decimal_Number}+$/u.test(contextual) ? valueOf(standalone, date, true) : contextual;
      if (field === 'y' && token.length > 2)
        return zero.repeat(Math.max(0, token.length - Array.from(value).length)) + value;
      if ((field === 'm' || field === 's') && token.length === 1 && value.startsWith(zero))
        return value.slice(zero.length);
      return value;
    };
  });
  return (date: Date) => parts.map(write => write(date)).join('');
}
