import {
  createRegionalFormatters, defaultRegionalFormats, localizationText, type Actor, type AppLocale,
  type RegionalFormats, type SystemFieldLabelKey,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';

export const csvValueLocale = (locale: AppLocale) => locale === 'fa' ? 'fa-u-nu-latn' : locale;

export async function regionalCsv(client: PoolClient, actor: Actor) {
  const {rows: [profile]} = await client.query<{
    language: AppLocale; zone: string; formats: RegionalFormats; labels: Partial<Record<SystemFieldLabelKey, string>>;
  }>(`SELECT settings.language, settings.zone, settings.formats, localization_field_labels(settings.language) AS labels
    FROM (
      SELECT coalesce($2::text,localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited)) AS language,
        coalesce(u.time_zone,admin_site_setting_text('timeZone')) AS zone,
        coalesce(u.regional_formats,admin_site_setting('regionalFormats')) AS formats
      FROM users u WHERE u.id=$1
    ) settings`, [actor.id, actor.language ?? null]);
  const {language, zone, formats, labels} = profile ?? {
    language: actor.language ?? 'en', zone: 'UTC', formats: defaultRegionalFormats, labels: {},
  };
  return {
    language,
    ...createRegionalFormatters(csvValueLocale(language), zone, formats),
    label: (key: SystemFieldLabelKey) => labels[key] ?? localizationText(language, key)!,
  };
}
