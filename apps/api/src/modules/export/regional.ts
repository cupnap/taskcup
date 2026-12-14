import {localizationText, systemFieldAlias, type Actor, type AppLocale, type ExportFormat, type RegionalFormats} from '@taskcup/shared';
import type {PoolClient} from 'pg';

export type RegionalExport = {locale: AppLocale; formats: RegionalFormats; zone: string; labels: Record<string, string>};

export async function exportRegion(client: PoolClient, actor: Actor, format: ExportFormat): Promise<RegionalExport | undefined> {
  if (format !== 'csv' && format !== 'excel-csv') return;
  const {rows: [result]} = await client.query<RegionalExport>(`
    SELECT coalesce($2::text,localization_user_language(coalesce(language_preference,language),language_inherited)) AS locale,
      current_setting('TimeZone') AS zone,
      coalesce(regional_formats,admin_site_setting('regionalFormats')) AS formats,
      localization_field_labels(coalesce($2::text,localization_user_language(coalesce(language_preference,language),language_inherited))) AS labels
    FROM users WHERE id=$1`, [actor.id, actor.language ?? null]);
  return result;
}

export function regionalExportLabel(region: RegionalExport, column: string, label?: string,
  fallback?: string,
) {
  const key = systemFieldAlias[column] ?? 'fields.' + column;
  return region.labels[key] ?? localizationText(region.locale, key) ??
    fallback ?? (label !== column ? label : undefined) ?? column;
}
