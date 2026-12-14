import {Controller, Get, Header, Inject, Put} from '@nestjs/common';
import {localeSchema, systemFieldLabelsSchema, type SystemFieldLabels} from '@taskcup/shared';
import {ApiError, Database, Require, UnscopedParams, parse} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiResponse} from '../../core/api-schema';

@Controller('admin/settings/system-field-labels')
@Require('admin-settings.manage')
export class SystemFieldLabelController {
  constructor(@Inject(Database) private readonly db: Database) {}

  @Get(':locale') @UnscopedParams('locale')
  @Header('Cache-Control', 'no-store')
  @ApiResponse(systemFieldLabelsSchema)
  async read(@ApiParam('locale', localeSchema) input: unknown): Promise<SystemFieldLabels> {
    const locale = parse(localeSchema, input);
    const {rows: [entry]} = await this.db.pool.query<SystemFieldLabels>(
      'SELECT version,labels FROM localization_system_field_labels WHERE locale=$1', [locale]);
    return entry ?? {version: 0, labels: {}};
  }

  @Put(':locale') @UnscopedParams('locale')
  @ApiResponse(systemFieldLabelsSchema) @ApiAdditionalResponse(409)
  save(@ApiParam('locale', localeSchema) input: unknown, @ApiBody(systemFieldLabelsSchema) body: unknown) {
    const locale = parse(localeSchema, input);
    const {version, labels} = parse(systemFieldLabelsSchema, body);
    return this.db.transaction(async ({client, publish}) => {
      // Share the lock order with the pack editor and refresh the browser's locale snapshot.
      const {rows: [settings]} = await client.query<{version: number; packVersion: number}>(`
        UPDATE admin_site_settings SET language_packs_version=language_packs_version+1 WHERE singleton
        RETURNING version, language_packs_version AS "packVersion"`);
      const write = version === 0
        ? `INSERT INTO localization_system_field_labels(locale,labels,version)
           SELECT $1,$2,$3+1 ON CONFLICT(locale) DO NOTHING`
        : `UPDATE localization_system_field_labels SET labels=$2,version=version+1 WHERE locale=$1 AND version=$3`;
      const {rows: [entry]} = await client.query<SystemFieldLabels>(write + ' RETURNING version,labels', [locale,labels,version]);
      if (!entry) throw new ApiError(409, 'CONFLICT', 'System field labels have changed');
      publish({type:'admin-settings.changed',payload:{version:settings!.version,languagePacksVersion:settings!.packVersion}});
      return entry;
    });
  }
}
