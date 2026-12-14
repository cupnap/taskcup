import type {PoolClient} from 'pg';
import {z} from 'zod';
import {ApiError} from '../../core';
import type {AnalyticsLanguage} from './analytics-render';

export {analyticsDownload, type AnalyticsDocument, type AnalyticsSection} from './analytics-render';
export {dashboardDocument, reportDocument} from './analytics-data';

export const analyticsFormatSchema = z.enum(['png', 'pdf']);
export const analyticsRepresentations = {
  'image/png': z.string().describe('PNG image'),
  'application/pdf': z.string().describe('PDF document'),
};
export const exportProhibited = () => new ApiError(403, 'POLICIES_EXPORT_DENIED', 'Data policy prohibits exporting these issues');

type Connection = Pick<PoolClient, 'query'>;
type Source = {sql: string; values: readonly unknown[]};
export async function requireAnalyticsProjects(client: Connection, source: Source) {
  const {rows: [result]} = await client.query<{denied: boolean}>(`
    WITH blocked AS MATERIALIZED (SELECT policy_blocked_projects('export') AS id)
    SELECT CASE WHEN EXISTS (SELECT FROM blocked) THEN EXISTS (
      SELECT FROM (${source.sql}) source JOIN blocked ON blocked.id=source.id
    ) ELSE false END AS denied`, [...source.values]);
  if (result!.denied) throw exportProhibited();
}

export function requireAnalyticsFields(client: Connection, fields: readonly string[]) {
  if (!fields.length) return;
  return requireAnalyticsProjects(client, {
    sql: 'SELECT owner_project_id AS id FROM customfield_definitions WHERE id=ANY($1::uuid[])',
    values: [fields],
  });
}

export function exportableProjectReferences(source: Source): Source {
  return {sql: `SELECT id FROM (${source.sql}) readable WHERE id NOT IN (SELECT policy_blocked_projects('export'))`, values: source.values};
}

export async function analyticsLocale(client: Connection, actorId: string) {
  const {rows: [locale]} = await client.query<{language: AnalyticsLanguage; zone: string}>(
    `SELECT localization_user_language(coalesce(language_preference,language),language_inherited) AS language,
      coalesce(time_zone,admin_site_setting_text('timeZone')) AS zone FROM users WHERE id=$1`, [actorId],
  );
  return locale!;
}
