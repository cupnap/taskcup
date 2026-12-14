import {Controller, Get, Inject, Injectable, Put, Req} from '@nestjs/common';
import {linkPreviewSettingsSchema, linkPreviewSettingsUpdateSchema, type LinkPreviewSettings, type LinkPreviewSettingsUpdate} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {ApiError, Database, parse, Require, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiQuery, ApiResponse} from '../../core/api-schema';
import {requireLiveMutationToken} from '../../core/token-admission';
import {previewHostEntry} from './preview-destinations';

type Connection = Pick<PoolClient, 'query'>;
const empty = z.object({}).strict();
const selection = 'internal_hosts AS "internalHosts",fetches_per_minute AS "fetchesPerMinute",version';

// Previews reach only public addresses. OUTBOUND_ALLOWLIST opens internal hosts for integrations an
// administrator configured, not for any URL a project member pastes; internal previews need this list.
export async function previewSettingsSnapshot(client: Connection) {
  const {rows: [settings]} = await client.query<{internalHosts: string[]; version: number}>(
    'SELECT internal_hosts AS "internalHosts",version FROM link_preview_settings WHERE singleton');
  return settings ?? {internalHosts: [], version: 0};
}

function invalidHost(index: number) {
  return new ApiError(400, 'INVALID_INPUT', 'Use a host name, IP address or CIDR network, optionally with a port', [
    {code: 'custom', path: ['internalHosts', index]},
  ]);
}

@Injectable()
export class LinkPreviewSettingsStore {
  constructor(@Inject(Database) private readonly db: Database) {}

  async read(): Promise<LinkPreviewSettings> {
    const {rows: [settings]} = await this.db.pool.query<LinkPreviewSettings>(`SELECT ${selection} FROM link_preview_settings WHERE singleton`);
    return settings!;
  }

  update(actor: ActorRequest['actor'], input: LinkPreviewSettingsUpdate) {
    const hosts = [...new Set(input.internalHosts.map(host => host.toLowerCase()))];
    hosts.forEach((host, index) => {
      try {
        previewHostEntry(host);
      } catch {
        throw invalidHost(index);
      }
    });
    return this.db.transaction(async ({client}) => {
      const {rows: [current]} = await client.query<{version: number; internalHosts: string[]}>(
        'SELECT version,internal_hosts AS "internalHosts" FROM link_preview_settings WHERE singleton FOR UPDATE');
      await requireLiveMutationToken(client, actor);
      if (current!.version !== input.version)
        throw new ApiError(409, 'CONFLICT', 'Preview settings have changed. Reload them and try again');
      const {rows: [settings]} = await client.query<LinkPreviewSettings>(
        `UPDATE link_preview_settings SET internal_hosts=$1,fetches_per_minute=$2,version=version+1 WHERE singleton RETURNING ${selection}`,
        [hosts, input.fetchesPerMinute],
      );
      // A removed entry drops the results it admitted; an added one retries the refused results. Public pages stay.
      const removed = current!.internalHosts.filter(host => !hosts.includes(host));
      const added = hosts.filter(host => !current!.internalHosts.includes(host));
      if (removed.length) {
        await client.query('DELETE FROM link_previews WHERE cardinality(entries)>0 AND entries && $1::text[]', [removed]);
        await client.query("UPDATE link_preview_jobs SET checkpoint=NULL WHERE (checkpoint->'entries') ?| $1::text[]", [removed]);
      }
      if (added.length) await client.query('DELETE FROM link_previews WHERE refused');
      return settings!;
    });
  }
}

@Controller('admin/links/previews')
@Require('links.previews.manage')
export class LinkPreviewSettingsController {
  constructor(@Inject(LinkPreviewSettingsStore) private readonly settings: LinkPreviewSettingsStore) {}

  @Get()
  @ApiResponse(linkPreviewSettingsSchema)
  read(@ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.settings.read();
  }

  @Put()
  @ApiAdditionalResponse(409)
  @ApiResponse(linkPreviewSettingsSchema)
  update(@Req() req: ActorRequest, @ApiBody(linkPreviewSettingsUpdateSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.settings.update(req.actor, parse(linkPreviewSettingsUpdateSchema, body));
  }
}
