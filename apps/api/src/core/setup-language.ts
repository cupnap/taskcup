import {defaultProjectName, type AppLocale} from '@taskcup/shared';
import type {PoolClient} from 'pg';

import {setupCopy, stockLinkKeys} from './setup-copy';

// Called before the first account is inserted, under the administrator-creation lock.
export async function initializeSiteLanguage(client: PoolClient, language: AppLocale) {
  await client.query(`UPDATE admin_site_settings
    SET version=version+1,language_preference=$1 WHERE singleton AND localization_site_language() IS DISTINCT FROM $1`, [language]);

  const {roles, defaultScheme, typeScheme, priorityScheme, visitor, links} = setupCopy[language];
  await client.query(`WITH labels AS MATERIALIZED (
      SELECT kind,key,canonical_name,coalesce(names->$1::text->>'name', names->'en'->>'name') AS name,names AS translations
      FROM localization_stock_constants CROSS JOIN LATERAL (
        SELECT jsonb_build_object('ru',jsonb_build_object('name',canonical_name)) || translations AS names
      ) stock WHERE kind IN ('type','priority','resolution','status')
    ), types AS (
      UPDATE issue_type_catalogue c SET name=l.name,translations=localization_fill_stock_translations(l.translations,c.translations)
      FROM labels l WHERE l.kind='type' AND c.name=l.canonical_name AND c.version=1 AND c.team_project_id IS NULL
    ), priorities AS (
      UPDATE issue_priorities c SET name=l.name,translations=localization_fill_stock_translations(l.translations,c.translations)
      FROM labels l WHERE l.kind='priority' AND c.name=l.canonical_name AND c.version=1
    ), resolutions AS (
      UPDATE issue_resolutions c SET name=l.name,translations=localization_fill_stock_translations(l.translations,c.translations)
      FROM labels l WHERE l.kind='resolution' AND c.legacy_key=l.key AND c.name=l.canonical_name AND c.version=1
    )
    UPDATE localization_stock_constants c SET canonical_name=l.name,translations=l.translations
    FROM labels l WHERE c.kind=l.kind AND c.key=l.key`, [language]);
  await client.query(`INSERT INTO localization_stock_constants(kind,key,canonical_name,translations) VALUES
    ('board','default',$1,'{}'),('workflow','default',$2,'{}'),('visitor','default',$3,'{}')
    ON CONFLICT (kind,key) DO UPDATE SET canonical_name=excluded.canonical_name`,
    [defaultProjectName('board', language), defaultProjectName('workflow', language), visitor]);
  await client.query(`UPDATE permission_roles r SET name=l.name FROM
    unnest(ARRAY['admin','member','viewer'],$1::text[]) l(id,name) WHERE r.id=l.id`, [roles]);
  await client.query(`UPDATE permission_schemes SET name=$1
    WHERE id='00000000-0000-4000-8000-000000000001' AND version=1`, [defaultScheme]);
  await client.query(`UPDATE notification_schemes SET name=$1
    WHERE id='00000000-0000-4000-8000-000000000007' AND name='По умолчанию'`, [defaultScheme]);
  await client.query(`UPDATE issue_config_schemes SET name=CASE kind WHEN 'type-schemes' THEN $1 ELSE $2 END
    WHERE system_default AND version=1`, [typeScheme, priorityScheme]);
  await client.query(`UPDATE issue_link_types k SET name=l.name,outward=l.outward,inward=l.inward
    FROM unnest($1::text[],$2::text[],$3::text[],$4::text[]) l(key,name,outward,inward)
    WHERE k.outward_key=l.key AND k.version=1`, [stockLinkKeys, ...([0,1,2] as const).map(index => links.map(link => link[index]))]);
}
