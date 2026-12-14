import {Inject, Injectable} from '@nestjs/common';
import type {AppLocale, SiteSettings, SiteSettingsPatch, SiteSettingsPublic} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database, wakeWorkOnCommit} from '../../core';
import {assertProjectKeyPolicy} from '../../core/project-key-policy';
import {queryIndexWork} from '../query';
import {validRaster} from './raster';
import {prepareBanner} from './banner';

type StoredSettings = Omit<SiteSettings, 'mode' | 'version' | 'baseUrl'> & {baseUrl: string | null};
type SettingsRow = {settings: StoredSettings; language: AppLocale | null; version: number; signup: 'public' | 'approved' | 'closed'};

function settingsResult({settings, language, version, signup}: SettingsRow): SiteSettings {
  return {
    ...settings,
    language: language ?? settings.language,
    indexingLanguage: settings.indexingLanguage ?? 'russian',
    baseUrl: settings.baseUrl ?? new URL(process.env.APP_ORIGIN ?? 'http://localhost:5173').origin,
    version,
    mode: signup === 'closed' ? 'private' : 'public',
  };
}

@Injectable()
export class AdminSettings {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {}

  async read(connection: Pick<PoolClient, 'query'> = this.db.pool) {
    const {rows: [row]} = await connection.query<SettingsRow>(
      'SELECT s.settings,s.language_preference AS language,s.version,p.signup FROM admin_site_settings s CROSS JOIN sso_policy p');
    return settingsResult(row!);
  }

  // A public response has an explicit projection. Private announcement text requires a current session.
  async forSite(cookie: string | undefined): Promise<SiteSettingsPublic> {
    const actor = cookie ? await this.access.authenticate(cookie, false) : null;
    const {rows:[row]} = await this.db.pool.query<SettingsRow & {
      bannerVersion: number; dismissed: number | null; installedLanguages: AppLocale[]; languagePacksVersion: number;
    }>(`
      SELECT s.settings,s.language_preference AS language,s.version,p.signup,s.banner_version AS "bannerVersion",u.site_banner_dismissed AS dismissed,
        s.language_packs_version AS "languagePacksVersion",
        ARRAY(
          SELECT locale FROM localization_language_packs
          UNION SELECT locale FROM localization_system_field_labels WHERE labels<>'{}'::jsonb ORDER BY locale
        ) AS "installedLanguages"
      FROM admin_site_settings s CROSS JOIN sso_policy p LEFT JOIN users u ON u.id=$1`,[actor?.id ?? null]);
    const {version,name,language,timeZone,regionalFormats,appearance,features,banner,defaults} = settingsResult(row!);
    const visible = banner && (banner.audience === 'everyone' || actor) &&
      (!banner.dismissible || row!.dismissed !== row!.bannerVersion) ? banner : null;
    return {version,name,language,timeZone,regionalFormats,appearance,features,shareByDefault:defaults.shareByDefault,banner:visible,
      installedLanguages:row!.installedLanguages,
      languagePacksVersion:row!.languagePacksVersion,
      ...(visible && {bannerRevision:row!.bannerVersion})};
  }

  dismissBanner(user: string, revision: number) {
    return this.db.transaction(async ({client}) => {
      const {rows:[banner]} = await client.query<{version:number;dismissible:boolean}>(`
        SELECT banner_version AS version,(settings->'banner'->'dismissible')='true'::jsonb AS dismissible
        FROM admin_site_settings WHERE singleton FOR SHARE`);
      if (!banner?.dismissible) throw new ApiError(404,'NOT_FOUND','Dismissible announcement not found');
      if (banner.version !== revision) throw new ApiError(409,'CONFLICT','The announcement has changed');
      await client.query(`UPDATE users SET site_banner_dismissed=$2 WHERE id=$1 AND active
        AND site_banner_dismissed IS DISTINCT FROM $2`,[user,revision]);
    });
  }

  async save({version, mode, ...patch}: SiteSettingsPatch) {
    if (patch.banner) patch.banner = prepareBanner(patch.banner);
    if (patch.baseUrl !== undefined) patch.baseUrl = new URL(patch.baseUrl).origin;
    if (patch.appearance && ![patch.appearance.logo, patch.appearance.favicon].every(validRaster))
      throw new ApiError(400, 'INVALID_INPUT', 'Invalid raster image');
    return this.db.transaction(async ({client, publish}) => {
      if (patch.advanced) await assertProjectKeyPolicy(client,patch.advanced);
      if (patch.timeZone && !(await client.query('SELECT FROM pg_timezone_names WHERE name=$1', [patch.timeZone])).rowCount)
        throw new ApiError(400, 'INVALID_INPUT', 'Unknown time zone');
      if (mode !== undefined) await this.access.lockPermissionChanges(client);
      const {rows: [updated]} = await client.query<{version: number}>(`
        UPDATE admin_site_settings SET version=version+1, settings=settings || ($2::jsonb - 'language'),
          language_preference=coalesce($2::jsonb->>'language',language_preference),
          banner_version=banner_version+CASE
            WHEN $2::jsonb ? 'banner' AND settings->'banner' IS DISTINCT FROM $2::jsonb->'banner' THEN 1 ELSE 0 END,
          onboarding_version=onboarding_version+CASE
            WHEN $2::jsonb ? 'onboarding' AND settings->'onboarding' IS DISTINCT FROM $2::jsonb->'onboarding'
            THEN 1 ELSE 0 END
        WHERE singleton AND version=$1 RETURNING version`, [version, JSON.stringify(patch)]);
      if (!updated) throw new ApiError(409, 'CONFLICT', 'Site settings have changed');
      if (patch.indexingLanguage) {
        await client.query('SELECT singleton FROM query_index_language WHERE singleton FOR UPDATE');
        const {rowCount} = await client.query(`UPDATE query_index_language SET requested=$1,source=0,cursor=NULL,
          active=CASE WHEN $1='russian' THEN $1 ELSE active END
          WHERE singleton AND requested<>$1`, [patch.indexingLanguage]);
        if (rowCount) wakeWorkOnCommit(client,queryIndexWork);
      }
      if (mode !== undefined) {
        const {rowCount} = await client.query(
          'UPDATE sso_policy SET signup=$1 WHERE signup IS DISTINCT FROM $1', [mode === 'public' ? 'public' : 'closed']);
        if (rowCount) publish({type: 'sso.configuration.changed', payload: {kind: 'policy'}});
      }
      publish({type: 'admin-settings.changed', payload: {version: updated.version}});
      return this.read(client);
    });
  }

  async onboarding(user: string) {
    const {rows: [row]} = await this.db.pool.query<{prompt: NonNullable<SiteSettings['onboarding']>; version: number}>(`
      SELECT s.settings->'onboarding' AS prompt, s.onboarding_version AS version
      FROM users u CROSS JOIN admin_site_settings s
      WHERE u.id=$1 AND u.active AND NOT u.service_account AND NOT u.anonymous_author
        AND u.site_onboarding_seen=0 AND s.settings->'onboarding'<>'null'::jsonb`, [user]);
    return row ? {...row.prompt, version: row.version} : null;
  }

  async acknowledgeOnboarding(user: string, version: number) {
    await this.db.transaction(async ({client}) => {
      const {rows: [settings]} = await client.query<{version: number}>(`
        SELECT onboarding_version AS version FROM admin_site_settings
        WHERE singleton AND settings->'onboarding'<>'null'::jsonb FOR SHARE`);
      if (version !== settings?.version) throw new ApiError(409, 'CONFLICT', 'The onboarding message has changed');
      await client.query(`UPDATE users SET site_onboarding_seen=$2
        WHERE id=$1 AND active AND NOT service_account AND NOT anonymous_author AND site_onboarding_seen=0`, [user, version]);
    });
  }
}
