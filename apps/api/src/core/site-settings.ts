import type {Actor, QueryFilterShare, SiteFeature, SiteSettings} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError} from './errors';

type Connection = Pick<PoolClient, 'query'>;
type StoredSettings = Omit<SiteSettings, 'version' | 'mode' | 'baseUrl'> & {baseUrl: string | null};

export async function readSiteSetting<K extends keyof StoredSettings>(
  connection: Connection, key: K, lock = false,
): Promise<StoredSettings[K]> {
  const {rows: [row]} = await connection.query<{value: StoredSettings[K]}>(
    lock
      ? 'SELECT settings->$1 AS value FROM admin_site_settings WHERE singleton FOR SHARE'
      : 'SELECT admin_site_setting($1) AS value',
    [key]);
  return row!.value;
}

export async function siteFeatureEnabled(connection: Connection, feature: SiteFeature, lock = false) {
  return (await readSiteSetting(connection, 'features', lock))[feature];
}

export function siteFeatureDisabled() {
  return new ApiError(409, 'SITE_FEATURE_DISABLED', 'This feature is disabled for the site');
}

export async function requireSiteFeature(connection: Connection, feature: SiteFeature, lock = true) {
  if (!(await siteFeatureEnabled(connection, feature, lock))) throw siteFeatureDisabled();
}

export async function siteBaseUrl(connection: Connection) {
  const configured = await readSiteSetting(connection, 'baseUrl');
  return new URL(configured ?? process.env.APP_ORIGIN ?? 'http://localhost:5173').origin;
}

export async function siteDefaultShare(connection: Connection, actor: Actor): Promise<QueryFilterShare> {
  const allowed = !actor.anonymous && !actor.guest && (await readSiteSetting(connection, 'defaults')).shareByDefault;
  return {kind: allowed ? 'all' : 'private'};
}

// The preference is optional. Use the site's time zone for unconfigured users.
export const actorTimeZoneSql = (preference: string) =>
  `coalesce(${preference},admin_site_setting_text('timeZone'))`;
