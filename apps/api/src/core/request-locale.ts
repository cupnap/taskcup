import {localeSchema, localizationText, matchLocale, type Actor, type AppLocale} from '@taskcup/shared';
import type {Request} from 'express';
import type {PoolClient} from 'pg';

export function preferredRequestLocale(req: Request, fallback?: AppLocale) {
  if (!req.headers?.['accept-language']) return fallback;
  for (const tag of req.acceptsLanguages()) {
    if (tag === '*') return fallback;
    const locale = matchLocale(tag);
    if (locale) return locale;
  }
  return fallback;
}

export async function siteLanguage(connection: Pick<PoolClient, 'query'>): Promise<AppLocale> {
  const {rows: [row]} = await connection.query<{language: string}>('SELECT localization_site_language() AS language');
  const parsed = localeSchema.safeParse(row?.language);
  return parsed.success ? parsed.data : 'en';
}

export async function publicRequestLocale(req: Request): Promise<AppLocale> {
  req.res?.vary('Accept-Language');
  const resolve = req.res?.locals.resolveSiteLocale as (() => Promise<AppLocale>) | undefined;
  const locale = preferredRequestLocale(req) ?? await resolve?.() ?? 'en';
  req.res?.setHeader('Content-Language', locale);
  return locale;
}

export function errorLocale(req: Request & {actor?: Actor}) {
  if (req.actor?.language) return req.actor.language;
  req.res?.vary('Accept-Language');
  const locale = preferredRequestLocale(req);
  if (locale) req.res?.setHeader('Content-Language', locale);
  return locale;
}

export async function sessionErrorLocale(req: Request & {actor?: Actor}) {
  const resolve = req.res?.locals.resolveSessionLocale as (() => Promise<AppLocale | undefined>) | undefined;
  req.res?.vary('Cookie');
  let locale: AppLocale | undefined;
  try { locale = await resolve?.(); } catch { /* The parser or router can still return its original error during a database outage. */ }
  if (!locale) return publicRequestLocale(req);
  req.res?.setHeader('Content-Language', locale);
  return locale;
}

export const systemActorName = (locale: AppLocale | undefined) => localizationText(locale ?? 'en', 'actors.system')!;
