import {Parser} from 'htmlparser2';
import {ApiError} from '../../../core/errors';

export type Row = Record<string,unknown>;
export type Document = {issues: Row[]};
export type Comment = {body: string; author?: string; createdAt?: string};

export const invalidProvider = () => new ApiError(400,'IMPORT_INVALID_PROVIDER','Invalid export file for the selected provider');

export function object(input: unknown): Row {
  return input !== null && typeof input === 'object' && !Array.isArray(input) ? input as Row : {};
}

export function list(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}

export function collection(...candidates: unknown[]): unknown[] {
  const found = candidates.find(Array.isArray);
  if (!found) throw invalidProvider();
  return found;
}

export function text(input: unknown): string | undefined {
  return typeof input === 'string' && input.trim() ? input : undefined;
}

export function reference(input: unknown): string | undefined {
  return text(input)?.trim() ?? (typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 ? String(input) : undefined);
}

export function name(input: unknown) {
  return text(input) ?? text(object(input).name) ?? text(object(input).title);
}

export function person(input: unknown) {
  const user = object(input);
  return text(user.email) ?? text(user.login) ?? text(user.username) ?? name(input);
}

export function present(fields: Row): Row {
  return Object.fromEntries(Object.entries(fields).filter(([,value]) => value !== undefined && (!Array.isArray(value) || value.length)));
}

export function values(items: unknown[], select: (input: unknown) => string | undefined): string[] {
  return [...new Set(items.flatMap(item => select(item) ?? []))];
}

export function split(input: unknown, separator = /[,;]/u) {
  return text(input)?.split(separator).map(value => value.trim()).filter(Boolean) ?? [];
}

export function bracketList(input: unknown) {
  const value = text(input);
  if (!value) return [];
  if (!value.startsWith('[') || !value.endsWith(']')) return split(value);
  try {
    return list(JSON.parse(value)).map(item => text(item)).filter((item): item is string => item !== undefined);
  } catch {
    return split(value.slice(1,-1));
  }
}

export function embeddedList(input: unknown) {
  if (Array.isArray(input)) return input;
  const value = text(input);
  if (!value) return [];
  try {
    return list(JSON.parse(value));
  } catch {
    return [];
  }
}

export function timestamp(input: unknown, unit: 'seconds'|'milliseconds' = 'milliseconds'): string | undefined {
  const value = reference(input);
  if (!value) return undefined;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) {
    return Number.isFinite(Date.parse(value)) ? value : undefined;
  }
  const bugzilla = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?: ([+-]\d{2})(\d{2}))?$/u.exec(value);
  if (bugzilla) {
    const [,date,time,hour,minute] = bugzilla;
    return canonicalTime(Date.parse(date + 'T' + time + (hour ? hour + ':' + minute : 'Z')));
  }
  if (/^\d{1,16}$/u.test(value)) return canonicalTime(Number(value) * (unit === 'seconds' ? 1000 : 1));
}

function canonicalTime(milliseconds: number) {
  const date = new Date(milliseconds);
  if (Number.isFinite(date.valueOf()) && date.getUTCFullYear() >= 1000 && date.getUTCFullYear() <= 9999) return date.toISOString();
}

const months = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];

function validDay(year: number, month: number, day: number) {
  const value = new Date(Date.UTC(year,month - 1,day));
  if (value.getUTCFullYear() === year && value.getUTCMonth() + 1 === month && value.getUTCDate() === day) {
    return value.toISOString().slice(0,10);
  }
}

export function dateOnly(input: unknown): string | undefined {
  const value = reference(input);
  if (!value) return undefined;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/u.exec(value);
  if (iso) return validDay(Number(iso[1]),Number(iso[2]),Number(iso[3])) ?? value;
  const english = /^([a-z]{3}) (\d{1,2}), (\d{4})$/iu.exec(value);
  if (english) return validDay(Number(english[3]),months.indexOf(english[1]!.toLowerCase()) + 1,Number(english[2])) ?? value;
  // Let the importer apply the selected date format to non-ISO strings.
  return timestamp(value)?.slice(0,10) ?? value;
}

export function seconds(input: unknown, unit: 'hours'|'minutes'|'milliseconds'): number | undefined {
  const value = reference(input) ?? (typeof input === 'number' && Number.isFinite(input) ? String(input) : undefined);
  if (!value || !/^\d+(?:\.\d+)?$/u.test(value)) return undefined;
  const duration = Number(value) * ({hours:3600,minutes:60,milliseconds:0.001})[unit];
  return Number.isSafeInteger(Math.round(duration)) ? Math.round(duration) : undefined;
}

export function htmlText(input: unknown) {
  const html = text(input);
  if (!html) return;
  const output: string[] = [];
  const blocks = new Set(['p','div','li','br','blockquote','pre','tr','h1','h2','h3','h4','h5','h6']);
  let hidden = 0;
  const parser = new Parser({
    onopentag(tag) {
      if (tag === 'script' || tag === 'style') hidden++;
      if (tag === 'br' && !hidden) output.push('\n');
    },
    ontext(value) {
      if (!hidden) output.push(value);
    },
    onclosetag(tag) {
      if (tag === 'script' || tag === 'style') hidden--;
      if (tag !== 'br' && !hidden && blocks.has(tag)) output.push('\n');
    },
  });
  parser.end(html);
  return text(output.join('').trim());
}

export function notes(input: unknown[], select: (item: Row) => {body?: string; author?: string; createdAt?: string}) {
  return input.flatMap(item => {
    const {body,author,createdAt} = select(object(item));
    if (body === undefined) return [];
    return [{body,...(author && {author}),...(createdAt && {createdAt})} satisfies Comment];
  });
}

export function url(input: unknown, base?: string) {
  const value = text(input);
  if (!value) return;
  try {
    const result = new URL(value,base);
    if ((result.protocol === 'http:' || result.protocol === 'https:') && !result.username && !result.password) return result.href;
  } catch {
    return;
  }
}
