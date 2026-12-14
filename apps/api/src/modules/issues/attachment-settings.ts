import { Controller, Get, Inject, Injectable, Put } from '@nestjs/common';
import { issueAttachmentSettingsSchema, type IssueAttachmentSettings } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { ApiError, Database, parse, Require } from '../../core';
import { ApiBody, ApiQuery, ApiResponse } from '../../core/api-schema';
import { wakeWorkOnCommit } from '../../core/database';
import { readSiteSetting } from '../../core/site-settings';
import { emptyIssueQuery } from './scope';

export const attachmentThumbnailWork = 'issues.attachments.thumbnails';

// The deployment ceiling bounds every configured limit and the MCP upload envelope.
export function maxUploadBytes() {
  const maxBytes = Number(process.env.ATTACHMENTS_MAX_BYTES ?? 25 * 1024 * 1024);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 2147483647)
    throw Error('Invalid ATTACHMENTS_MAX_BYTES');
  return maxBytes;
}

@Injectable()
export class AttachmentSettings {
  private readonly fallback = maxUploadBytes();

  constructor(@Inject(Database) private readonly db: Database) {}

  async configured(client: Pick<PoolClient, 'query'> = this.db.pool, lock = false): Promise<IssueAttachmentSettings> {
    const {rows: [settings]} = await client.query<IssueAttachmentSettings>(
      `SELECT enabled,coalesce(max_bytes,$1::int) AS "maxBytes",thumbnails,zip_enabled AS "zipEnabled"
       FROM issue_attachment_settings WHERE singleton${lock ? ' FOR SHARE' : ''}`, [this.fallback],
    );
    return settings!;
  }

  async get(client: Pick<PoolClient, 'query'> = this.db.pool, lock = false): Promise<IssueAttachmentSettings> {
    const settings = await this.configured(client,lock);
    const {attachments} = await readSiteSetting(client, 'features', lock);
    const {attachmentMaxMiB} = await readSiteSetting(client, 'advanced');
    return {
      ...settings,
      enabled: settings.enabled && attachments,
      maxBytes: attachmentMaxMiB === null
        ? settings.maxBytes
        : Math.min(settings.maxBytes, this.fallback, attachmentMaxMiB * 1024 * 1024),
    };
  }

  async uploadLimit(client?: PoolClient) {
    const settings = await this.get(client, !!client);
    if (!settings.enabled)
      throw new ApiError(403, 'ATTACHMENTS_DISABLED', 'Attachment uploads are disabled');
    return settings.maxBytes;
  }

  async acceptsKey(client: PoolClient, active: string) {
    const {rows: [row]} = await client.query<{accepted: boolean}>(
      'SELECT rotation_target IS NULL OR rotation_target=$1 AS accepted FROM issue_attachment_settings WHERE singleton FOR SHARE',
      [active],
    );
    return row?.accepted ?? false;
  }

  update(input: unknown) {
    const settings = parse(issueAttachmentSettingsSchema, input);
    return this.db.transaction(async ({client}) => {
      await client.query(
        'UPDATE issue_attachment_settings SET enabled=$1,max_bytes=$2,thumbnails=$3,zip_enabled=$4 WHERE singleton',
        [settings.enabled, settings.maxBytes, settings.thumbnails, settings.zipEnabled],
      );
      if (settings.thumbnails) wakeWorkOnCommit(client, attachmentThumbnailWork);
      return settings;
    });
  }
}

@Controller('admin/attachments')
@Require('issue.attachments.manage')
export class AttachmentSettingsController {
  constructor(@Inject(AttachmentSettings) private readonly settings: AttachmentSettings) {}

  @Get()
  @ApiResponse(issueAttachmentSettingsSchema)
  get(@ApiQuery(emptyIssueQuery) query: unknown) {
    parse(emptyIssueQuery, query);
    return this.settings.configured();
  }

  @Put()
  @ApiResponse(issueAttachmentSettingsSchema)
  update(@ApiBody(issueAttachmentSettingsSchema) body: unknown, @ApiQuery(emptyIssueQuery) query: unknown) {
    parse(emptyIssueQuery, query);
    return this.settings.update(body);
  }
}

@Controller('attachments/settings')
export class AttachmentCapabilitiesController {
  constructor(@Inject(AttachmentSettings) private readonly settings: AttachmentSettings) {}

  @Get()
  @Require('project.list')
  @ApiResponse(issueAttachmentSettingsSchema)
  get(@ApiQuery(emptyIssueQuery) query: unknown) {
    parse(emptyIssueQuery, query);
    return this.settings.get();
  }
}
