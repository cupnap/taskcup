import { AsyncLocalStorage } from 'node:async_hooks';
import { tqlMessage, weekStartFor, type Actor, type AppLocale, type IndexingLanguage, type TqlReason } from '@taskcup/shared';
import type {PoolClient} from 'pg';
import { ApiError } from '../../core';

type QueryLocale = {
  locale: AppLocale; weekStart: number; diagnostics?: Record<string, string> | null;
  calendar?: {instant: string; zone: string};
  indexingLanguage?: IndexingLanguage;
  lockIndex?: boolean;
};
const localization = new AsyncLocalStorage<QueryLocale>();
export function withQueryLocale<T>(locale: QueryLocale, work: () => T): T {
  return localization.run(locale, work);
}

export function bindQueryLocale<Args extends unknown[], Result>(work: (...args: Args) => Result) {
  const locale = localization.getStore();
  return locale ? (...args: Args) => withQueryLocale(locale, () => work(...args)) : work;
}

export async function withTransactionalQueryLocale<T>(client: PoolClient, actor: Actor, work: () => Promise<T>): Promise<T> {
  if (localization.getStore()) return work();
  const {rows: [profile]} = await client.query<{
    language: AppLocale; day: string; zone: string; previousZone: string; instant: string;
    diagnostics: Record<string, string> | null;
    indexingLanguage: IndexingLanguage;
  }>(`
    SELECT coalesce($2::text,localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited)) AS language, coalesce(u.regional_formats,admin_site_setting('regionalFormats'))->>'firstDayOfWeek' AS day,
      coalesce(u.time_zone,admin_site_setting_text('timeZone')) AS zone, current_setting('TimeZone') AS "previousZone",
      now()::text AS instant,localization_server_pack(coalesce($2::text,localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited)),'query') AS diagnostics,
      (SELECT active FROM query_index_language WHERE singleton) AS "indexingLanguage"
    FROM users u WHERE u.id=$1::uuid
  `, [actor.id, actor.language ?? null]);
  if (!profile) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in required');
  const {language: locale, day, zone, previousZone, instant, diagnostics, indexingLanguage} = profile;
  const weekStart = weekStartFor(locale, /^[0-6]$/.test(day) ? Number(day) : 'locale');
  const run = () => withQueryLocale({locale, weekStart, diagnostics, indexingLanguage, lockIndex: true, calendar: {instant, zone}}, work);
  if (zone === previousZone) return run();
  await client.query("SELECT set_config('TimeZone',$1,true)", [zone]);
  try {
    const result = await run();
    await client.query("SELECT set_config('TimeZone',$1,true)", [previousZone]);
    return result;
  } catch (error) {
    // SQL errors may already have aborted the transaction, in which case rollback restores the setting.
    await client.query("SELECT set_config('TimeZone',$1,true)", [previousZone]).catch(() => undefined);
    throw error;
  }
}

export function queryMessage(reason: TqlReason, value?: string) {
  const context = localization.getStore();
  return tqlMessage(reason, context?.locale ?? 'en', value, context?.diagnostics?.['query.diagnostic.' + reason]);
}

export function queryWeekStart() {return localization.getStore()?.weekStart ?? 1;}
export function queryCalendar() {return localization.getStore()?.calendar;}
export function queryLanguage() {return localization.getStore()?.locale;}
export function queryIndexingLanguage() {return localization.getStore()?.indexingLanguage ?? 'russian';}

export async function lockQueryIndexLanguage(client: PoolClient, usesIndex: () => boolean) {
  const context = localization.getStore();
  if (!context?.lockIndex || !usesIndex()) return;
  const {rows: [state]} = await client.query<{active: IndexingLanguage}>(
    'SELECT localization_query_index_language() AS active',
  );
  // A writable READ COMMITTED transaction may have observed a switch since it
  // read the profile. Compile and render against the state returned by the lock.
  context.indexingLanguage = state!.active;
  context.lockIndex = false;
}

export function invalid(source: string, offset: number, reason: TqlReason, value?: string): never {
  const lines = source.slice(0, offset).split('\n');
  const line = lines.length;
  const column = Array.from(lines.at(-1)!).length + 1;
  const message = queryMessage(reason, value);
  throw new ApiError(400, 'TQL_INVALID', message + ' (' + line + ', ' + column + ')', {
    reason,
    value,
    line,
    column,
    offset,
  });
}
