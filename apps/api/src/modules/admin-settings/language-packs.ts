import {Controller, Delete, Get, Header, HttpCode, Inject, Injectable, Post, Put, Req} from '@nestjs/common';
import {
  compileIcuMessage, languagePackMaxBytes, languagePackDeleteSchema, languagePackInstallSchema, languagePackManifestSchema, languagePackRevisionSchema,
  languagePackRollbackSchema, languagePackSchema, localeSchema, packIcuPattern, pageResultSchema, pageSchema,
  type AppLocale, type LanguagePack,
} from '@taskcup/shared';
import {AccessService, ApiError, Database, parse, Public, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiAuthenticatedDocumentBody, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import type {Request} from 'express';
import type {PoolClient} from 'pg';

const missingPack = () => new ApiError(404, 'NOT_FOUND', 'Resource not found');
const protectedKey = /^(?:(?:mfa|sso|oauth)\.|mail\.template\.(?:security|verification)\.|identity\.(?:login|signIn|email|password|reset|invite|choosePassword|newPassword|confirm))/;
type Messages = LanguagePack['messages'];
type Change = {operation: 'install'; messages: Messages; allowProtected?: boolean}
  | {operation: 'remove'} | {operation: 'rollback'; revision: number; allowProtected?: boolean};

function validateMessages(locale: AppLocale, messages: Messages) {
  for (const [key, message] of Object.entries(messages)) {
    try {
      const compiled = compileIcuMessage(packIcuPattern(message), locale);
      if (key.startsWith('query.diagnostic.')) {
        if (/\{\s*value\s*,\s*(?:number|date|time|plural|selectordinal)\b/.test(message))
          throw Error('Expected text');
        compiled.format({value: 'пример'});
      }
    } catch {
      throw new ApiError(400, 'INVALID_INPUT', 'Invalid ICU message', {key});
    }
  }
}
function serverMessages(messages: LanguagePack['messages']) {
  const entries = Object.entries(messages);
  return ['query.diagnostic.', 'mail.template.'].map(prefix => {
    const json = JSON.stringify(Object.fromEntries(entries.filter(([key]) => key.startsWith(prefix))));
    if (Buffer.byteLength(json) > 32768)
      throw new ApiError(400, 'INVALID_INPUT', 'Server translation section exceeds its size limit');
    return json;
  });
}

@Injectable()
export class LanguagePacks {
  constructor(@Inject(Database) private readonly db: Database) {}

  async manifest(connection: Pick<PoolClient, 'query'> = this.db.pool) {
    const {rows: [row]} = await connection.query<{version: number; installed: AppLocale[]}>(`
      SELECT language_packs_version AS version, ARRAY(SELECT locale FROM localization_language_packs ORDER BY locale) AS installed
      FROM admin_site_settings WHERE singleton
    `);
    return row!;
  }

  async read(locale: AppLocale, signedIn: boolean, includeFieldLabels = false) {
    const {rows: [pack]} = await this.db.pool.query<LanguagePack>(
      `SELECT $1::text AS locale,coalesce(p.messages,'{}'::jsonb)||coalesce(f.labels,'{}'::jsonb) AS messages
        FROM (SELECT $1::text AS locale) selection
        LEFT JOIN localization_language_packs p USING(locale)
        LEFT JOIN localization_system_field_labels f ON $3 AND f.locale=selection.locale
        WHERE (p.locale IS NOT NULL OR f.labels<>'{}'::jsonb)
          AND ($2::boolean OR (SELECT anonymous FROM policy_settings))`, [locale, signedIn, includeFieldLabels],
    );
    if (!pack) throw missingPack();
    return pack;
  }

  history(locale: AppLocale, page: ReturnType<typeof pageSchema.parse>) {
    return queryPage<{revision: number; recordedAt: Date; actorId: string | null; operation: Change['operation']; changedKeys: string[]}>(
      this.db, {sql: `SELECT revision,recorded_at AS "recordedAt",actor_id AS "actorId",operation,changed_keys AS "changedKeys"
        FROM localization_language_pack_history WHERE locale=$1`, values: [locale], cursorContext: locale},
      page, {keys: [], id: {column: 'revision', direction: 'desc'}});
  }

  save(locale: AppLocale, version: number, actorId: string, change: Change) {
    if (change.operation === 'install') validateMessages(locale, change.messages);
    return this.db.transaction(async ({client, publish}) => {
      const {rows: [settings]} = await client.query<{version: number; packVersion: number}>(
        `UPDATE admin_site_settings SET language_packs_version=language_packs_version+1
         WHERE singleton AND language_packs_version=$1 RETURNING version, language_packs_version AS "packVersion"`, [version],
      );
      if (!settings) throw new ApiError(409, 'CONFLICT', 'Language packs have changed');
      const {rows: [current]} = await client.query<{messages: Messages}>(
        'SELECT messages FROM localization_language_packs WHERE locale=$1', [locale]);
      let messages: Messages | undefined;
      if (change.operation === 'install') messages = change.messages;
      if (change.operation === 'rollback') {
        const {rows: [restored]} = await client.query<{messages: Messages | null}>(
          'SELECT messages FROM localization_language_pack_history WHERE locale=$1 AND revision=$2', [locale, change.revision]);
        if (!restored) throw missingPack();
        messages = restored.messages ?? undefined;
      }
      const previous = current?.messages ?? {};
      const keys = [...new Set([...Object.keys(previous), ...Object.keys(messages ?? {})])]
        .filter(key => previous[key] !== messages?.[key]).sort();
      if (change.operation !== 'remove' && !change.allowProtected) {
        const key = keys.find(key => protectedKey.test(key));
        if (key) throw new ApiError(400, 'INVALID_INPUT', 'Explicit approval is required to change a protected message', {key});
      }
      if (messages) {
        const projections = serverMessages(messages);
        await client.query(`
          INSERT INTO localization_language_packs(locale,messages,query_messages,mail_messages) VALUES ($1,$2,$3,$4)
          ON CONFLICT(locale) DO UPDATE SET
            messages=excluded.messages,query_messages=excluded.query_messages,mail_messages=excluded.mail_messages
        `, [locale, JSON.stringify(messages), ...projections]);
      } else {
        const deleted = await client.query('DELETE FROM localization_language_packs WHERE locale=$1', [locale]);
        if (!deleted.rowCount) throw missingPack();
      }
      await client.query(`INSERT INTO localization_language_pack_history (locale,revision,operation,actor_id,messages,changed_keys)
        VALUES ($1,$2,$3,$4,$5,$6)`, [locale, settings.packVersion, change.operation, actorId, messages ? JSON.stringify(messages) : null, keys]);
      publish({type: 'admin-settings.changed', payload: {version: settings.version, languagePacksVersion: settings.packVersion}});
      return this.manifest(client);
    });
  }
}

@Controller()
export class LanguagePacksController {
  constructor(@Inject(LanguagePacks) private readonly packs: LanguagePacks, @Inject(AccessService) private readonly access: AccessService) {}

  @Get('site/language-packs') @Public() @Header('Cache-Control', 'no-store')
  @ApiResponse(languagePackManifestSchema)
  manifest() {
    return this.packs.manifest();
  }

  @Get('site/language-packs/:locale') @Public() @UnscopedParams('locale') @Header('Cache-Control', 'private, no-store')
  @ApiResponse(languagePackSchema) @ApiAdditionalResponse(404)
  async pack(@Req() req: Request & {actor?: ActorRequest['actor']}, @ApiParam('locale', localeSchema) locale: unknown) {
    const language = parse(localeSchema, locale);
    const signedIn = !!(req.actor || await this.access.authenticate(req.get('cookie'), false));
    return this.packs.read(language, signedIn, true);
  }

  @Get('admin/settings/language-packs/:locale') @Require('admin-settings.inspect') @UnscopedParams('locale')
  @Header('Cache-Control', 'private, no-store') @ApiResponse(languagePackSchema) @ApiAdditionalResponse(404)
  adminPack(@ApiParam('locale', localeSchema) locale: unknown) {
    return this.packs.read(parse(localeSchema, locale), true);
  }

  @Get('admin/settings/language-packs/:locale/history') @Require('admin-settings.inspect') @UnscopedParams('locale')
  @ApiResponse(pageResultSchema(languagePackRevisionSchema))
  history(@ApiParam('locale', localeSchema) locale: unknown, @ApiQuery(pageSchema) query: unknown) {
    return this.packs.history(parse(localeSchema, locale), parse(pageSchema, query));
  }

  @Put('admin/settings/language-packs/:locale') @Require('admin-settings.manage') @UnscopedParams('locale')
  @ApiResponse(languagePackManifestSchema) @ApiAdditionalResponse(409, 413)
  install(@Req() req: ActorRequest, @ApiParam('locale', localeSchema) locale: unknown, @ApiAuthenticatedDocumentBody(languagePackInstallSchema,languagePackMaxBytes) body: unknown) {
    const {version, ...input} = parse(languagePackInstallSchema, body);
    return this.packs.save(parse(localeSchema, locale), version, req.actor.id, {operation: 'install', ...input});
  }

  @Post('admin/settings/language-packs/:locale/rollback') @HttpCode(200) @Require('admin-settings.manage') @UnscopedParams('locale')
  @ApiResponse(languagePackManifestSchema) @ApiAdditionalResponse(404, 409)
  rollback(@Req() req: ActorRequest, @ApiParam('locale', localeSchema) locale: unknown, @ApiBody(languagePackRollbackSchema) body: unknown) {
    const {version, ...input} = parse(languagePackRollbackSchema, body);
    return this.packs.save(parse(localeSchema, locale), version, req.actor.id, {operation: 'rollback', ...input});
  }

  @Delete('admin/settings/language-packs/:locale') @Require('admin-settings.manage') @UnscopedParams('locale')
  @ApiResponse(languagePackManifestSchema) @ApiAdditionalResponse(404, 409)
  uninstall(@Req() req: ActorRequest, @ApiParam('locale', localeSchema) locale: unknown, @ApiBody(languagePackDeleteSchema) body: unknown) {
    return this.packs.save(parse(localeSchema, locale), parse(languagePackDeleteSchema, body).version, req.actor.id, {operation: 'remove'});
  }
}
