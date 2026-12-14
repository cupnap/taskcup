import {invalid, queryCalendar, queryWeekStart} from './errors';
import type {HistoryQualifiers, Operand} from './parser';
import {backfillReady} from '../../core';
import {previousLoginBackfill} from './history-backfill';

const units = new Map([
  ['y', 'year'], ['M', 'month'], ['w', 'week'], ['d', 'day'], ['h', 'hour'], ['m', 'minute'],
]);

export type QueryCalendarSettings = {zone: boolean; weekStart: boolean};

export function dateOperand(source: string, bind: (value: unknown) => string, actorId: string, sessionId: string,
  settings: QueryCalendarSettings,
) {
  return (value: Operand): string => {
    const {text, offset} = value.token;
    if (value.args) {
      const name = text.toLowerCase();
      if (name === 'now' || name === 'currentlogin' || name === 'lastlogin') {
        if (value.args.length) invalid(source, offset, 'dateArguments');
        if (name === 'now') return 'now()';
        if (!sessionId) return 'NULL::timestamptz';
        let expression = 's.created_at';
        if (name === 'lastlogin') expression = backfillReady(previousLoginBackfill) ? 's.previous_login_at'
          : `CASE WHEN s.query_legacy_login_copied IS NULL THEN query_previous_legacy_login(s.user_id,s.id,s.created_at)
            ELSE s.previous_login_at END`;
        return '(SELECT ' + expression + ' FROM sessions s WHERE s.id=' + bind(sessionId) +
          '::uuid AND s.user_id=' + bind(actorId) + '::uuid)';
      }
      const match = /^(start|end)of(day|week|month|year)$/i.exec(text);
      if (!match) invalid(source, offset, 'dateFunction');
      if (value.args.length > 1) invalid(source, offset, 'dateArguments');
      const unit = match[2]!.toLowerCase();
      settings.zone = true;
      if (unit === 'week') settings.weekStart = true;
      const argument = value.args[0];
      const shiftDays = unit === 'week' ? (queryWeekStart() + 6) % 7 : 0;
      const shift = shiftDays ? bind(shiftDays) + "::int * interval '1 day'" : undefined;
      // Bind the profile and transaction clock so the planner can fold the
      // boundary before estimating the date range.
      const profile = queryCalendar();
      const zone = profile ? bind(profile.zone) + '::text' : "current_setting('TimeZone')";
      const localTime = profile ? '(' + bind(profile.instant) + '::timestamptz AT TIME ZONE ' + zone + ')' : 'localtimestamp';
      const origin = shift ? localTime + ' - ' + shift : localTime;
      let calendar = "date_trunc('" + unit + "'," + origin + ')' + (shift ? ' + ' + shift : '');
      if (match[1]!.toLowerCase() === 'end') calendar += " + interval '1 " + unit + "'";
      if (argument) {
        const offset = /^([+-]?\d{1,5})([yMwdhm])?$/.exec(argument.text);
        if (!offset) invalid(source, argument.offset, 'dateUnit');
        const step = offset[2] ? units.get(offset[2])! : unit;
        const amount = Number(offset[1]);
        if ((step === 'year' && amount < -4000) || (step === 'month' && amount < -48000))
          invalid(source, argument.offset, 'dateUnit');
        calendar += ' + ' + bind(amount) + "::int * interval '1 " + step + "'";
      }
      const boundary = '((' + calendar + ') AT TIME ZONE ' + zone + ')';
      return match[1]!.toLowerCase() === 'start' ? boundary : '(' + boundary + " - interval '1 microsecond')";
    }
    const relative = /^([+-]?\d{1,5})([dwhm])$/.exec(text);
    if (relative) {
      if (relative[2] === 'd' || relative[2] === 'w') settings.zone = true;
      return '(now() + ' + bind(Number(relative[1])) + "::int * interval '1 " + units.get(relative[2]!) + "')";
    }
    if (/^[+-]?\d+[a-z]+$/i.test(text)) invalid(source, offset, 'dateUnit');
    const local = /^(\d{4})[-/](\d\d)[-/](\d\d) ([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
    if (local) {
      settings.zone = true;
      const day = local[1] + '-' + local[2] + '-' + local[3];
      const parsed = Date.parse(day + 'T00:00:00Z');
      if (!Number.isFinite(parsed) || local[1] === '0000' || new Date(parsed).toISOString().slice(0, 10) !== day)
        invalid(source, offset, 'invalidDate');
      return '(' + bind(day + ' ' + local[4] + ':' + local[5]) + "::timestamp AT TIME ZONE current_setting('TimeZone'))";
    }
    const literal = /^\d{4}\/\d\d\/\d\d$/.test(text) ? text.replaceAll('/', '-') : text;
    const calendar =
      /^(\d{4}-\d\d-\d\d)(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d))?$/.exec(literal);
    const day = calendar && Date.parse(calendar[1] + 'T00:00:00Z');
    if (!Number.isFinite(Date.parse(literal)) || !calendar || day == null || !Number.isFinite(day) ||
      literal.startsWith('0000') || new Date(day).toISOString().slice(0, 10) !== calendar[1])
      invalid(source, offset, 'invalidDate');
    if (!/(Z|[+-]\d\d:\d\d)$/.test(literal)) settings.zone = true;
    return bind(literal) + '::timestamptz';
  };
}

export const isCalendarDate = (value: Operand) => !value.args && /^\d{4}[-/]\d{2}[-/]\d{2}$/.test(value.token.text);

export function historyDateConditions({after, before, on, during}: HistoryQualifiers,
  date: ReturnType<typeof dateOperand>, settings: QueryCalendarSettings,
) {
  const conditions: string[] = [];
  if (after) conditions.push('h.created_at>' + date(after));
  if (before) conditions.push('h.created_at<' + date(before));
  if (on) {
    settings.zone = true;
    const day = '(' + date(on) + ')::date::timestamptz';
    conditions.push('h.created_at>=' + day, 'h.created_at<' + day + "+interval '1 day'");
  }
  if (during) {
    const [from, to] = during;
    const end = date(to);
    conditions.push('h.created_at>=' + date(from), isCalendarDate(to)
      ? 'h.created_at<' + end + "+interval '1 day'" : 'h.created_at<=' + end);
  }
  return conditions;
}
