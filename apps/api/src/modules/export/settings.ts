import {Inject, Injectable} from '@nestjs/common';
import type {ExportSettings, ExportSettingsPatch} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError, Database} from '../../core';

const columns = 'version,max_rows AS "maxRows",max_files_per_owner AS "maxFilesPerOwner",max_bytes_per_owner AS "maxBytesPerOwner"';
type SettingsRow = Omit<ExportSettings, 'maxRows' | 'maxBytesPerOwner'> & {maxRows: number | null; maxBytesPerOwner: string};
export function synchronousExportLimit() {
  const limit = Number(process.env.QUERY_EXPORT_MAX_ROWS);
  return Number.isSafeInteger(limit) && limit >= 1 && limit <= 200_000 ? limit : 50_000;
}

export async function readExportSettings(db: Pick<PoolClient, 'query'>): Promise<ExportSettings> {
  const {rows: [row]} = await db.query<SettingsRow>('SELECT ' + columns + ' FROM export_settings');
  return {...row!, maxRows: row!.maxRows ?? 200_000, maxBytesPerOwner: Number(row!.maxBytesPerOwner)};
}

@Injectable()
export class ExportConfiguration {
  constructor(@Inject(Database) private readonly db: Database) {}

  read() {
    return readExportSettings(this.db.pool);
  }

  update({version, maxRows, maxFilesPerOwner, maxBytesPerOwner}: ExportSettingsPatch) {
    return this.db.transaction(async ({client, publish}) => {
      const {rows: [row]} = await client.query<SettingsRow>(
        `UPDATE export_settings SET version=version+1,max_rows=$2,max_files_per_owner=coalesce($3,max_files_per_owner),
          max_bytes_per_owner=coalesce($4,max_bytes_per_owner) WHERE version=$1 RETURNING ` + columns,
        [version, maxRows, maxFilesPerOwner, maxBytesPerOwner],
      );
      if (!row) throw new ApiError(409, 'CONFLICT', 'Export settings have changed');
      const result = {...row, maxRows, maxBytesPerOwner: Number(row.maxBytesPerOwner)};
      publish({type: 'export.settings.changed', payload: {
        version: result.version, maxRows,
        ...(maxFilesPerOwner !== undefined && {maxFilesPerOwner}),
        ...(maxBytesPerOwner !== undefined && {maxBytesPerOwner}),
      }});
      return result;
    });
  }
}
