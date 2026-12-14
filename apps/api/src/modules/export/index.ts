import {Controller, Get, Inject, Module, Patch, Req, Res, StreamableFile, UseFilters} from '@nestjs/common';
import {exportMedia, exportSettingsPatchSchema, exportSettingsSchema, issueExportJsonSchema, issueExportSchema, issueKeySchema, searchExportSchema, type ExportFormat, type SearchExportInput} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {chargeRead, FixedReadQuota, ManualReadQuota} from '../../core/api-admission';
import {appendAudit, auditActor, clientFamily} from '../../core/audit';
import {clientAddress} from '../../core/client-address';
import {ApiAdditionalResponse, ApiBody, ApiMediaType, ApiParam, ApiQuery, ApiResponse, ApiResponseMedia} from '../../core/api-schema';
import {featureModule as IssuesModule} from '../issues';
import {ClientSignal, featureModule as QueryModule, QueryBusyFilter} from '../query';
import {requireLiveExportActor} from './credential';
import {ExportJobsController, exportJobProviders} from './jobs-controller';
import {IssueExports} from './service';
import {ExportConfiguration} from './settings';

const media = Object.fromEntries(Object.values(exportMedia).map(({type, extension}) => [
  type, type === 'application/json' ? issueExportJsonSchema
    : z.string().describe(extension === 'xlsx' || extension === 'docx' ? 'Office Open XML file' : 'Export document'),
]));
const singleMedia = Object.fromEntries(['xml', 'docx', 'print-details', 'pdf'].map(key => {
  const type = exportMedia[key as keyof typeof exportMedia].type;
  return [type, media[type]!];
}));

function download(res: Response, result: Awaited<ReturnType<IssueExports['single']>>, format: ExportFormat) {
  const {type, extension} = exportMedia[format];
  const print = format === 'print-list' || format === 'print-details';
  const filename = result.filename + '.' + extension;
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Taskcup-Export-Scope', result.scope);
  if (result.locale) res.setHeader('Content-Language', result.locale);
  if (print) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
  }
  return new StreamableFile(result.file.createReadStream({start: 0}), {
    type: extension === 'xlsx' || extension === 'docx' || extension === 'pdf' ? type : type + '; charset=utf-8',
    disposition: (print ? 'inline' : 'attachment') + '; filename="' + filename + '"',
  });
}

@Controller()
@UseFilters(QueryBusyFilter)
class IssueExportController {
  constructor(
    @Inject(IssueExports) private readonly exports: IssueExports,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(Database) private readonly db: Database,
  ) {}

  private async deliver(req: ActorRequest, res: Response, result: Awaited<ReturnType<IssueExports['single']>>,
    format: ExportFormat, signal: AbortSignal, record?: () => Promise<void>) {
    try {
      await requireLiveExportActor(this.access, req, 'query.search');
      if (signal.aborted) throw new ApiError(499, 'CLIENT_CLOSED_REQUEST', 'The client closed the request');
      await record?.();
      return download(res, result, format);
    } catch (error) {
      await result.file.close();
      throw error;
    }
  }

  @Get('query/export')
  @ManualReadQuota()
  @Require('query.search')
  @ApiMediaType('text/csv')
  @ApiResponseMedia(media)
  @ApiAdditionalResponse(403, 422)
  async search(@Req() req: ActorRequest, @Res({passthrough: true}) res: Response,
    @ApiQuery(searchExportSchema) query: unknown, @ClientSignal() signal: AbortSignal) {
    const input = parse(searchExportSchema, query);
    const result = await chargeRead(req,()=>this.exports.searchResult(req.actor,input,signal),{
      rows: value=>value.rows, dispose: value=>value.file.close(),
    });
    return this.deliver(req, res, result, input.format, signal, () => this.recordSearch(req, input, result.rows));
  }

  private async recordSearch(req: ActorRequest, {q, filterId}: SearchExportInput, rows: number) {
    if (req.method !== 'GET') return;
    const ip = await clientAddress(req);
    const filter = [filterId && 'filter:' + filterId,
      /^project = [A-Z][A-Z0-9_]{0,20}(?: ORDER BY key(?: (?:ASC|DESC))?)?$/i.test(q ?? '') && q].filter(Boolean).join(' ');
    await this.db.transaction(async tx => {
      await appendAudit(tx.client, null, {...auditActor(req.actor), action:'query.export', projectId:null,
        objectId:filterId ?? null, ip, userAgent:clientFamily(req.get('user-agent')),
        details:{method:'GET', route:'/query/export', rows, filter}});
      if (rows) tx.publish({type:'security-detect.activity', payload:{id:req.actor.id, kind:'massExport', count:rows}});
    });
  }

  @Get('export/issues/:key')
  @FixedReadQuota('One rendered issue document')
  @Require('query.search')
  @UnscopedParams('key')
  @ApiMediaType('text/html')
  @ApiResponseMedia(singleMedia)
  @ApiAdditionalResponse(403, 404, 422)
  async single(@Req() req: ActorRequest, @Res({passthrough: true}) res: Response,
    @ApiParam('key', issueKeySchema) rawKey: string, @ApiQuery(issueExportSchema) query: unknown,
    @ClientSignal() signal: AbortSignal) {
    const key = parse(issueKeySchema, rawKey);
    const {format} = parse(issueExportSchema, query);
    return this.deliver(req, res, await this.exports.single(req.actor, key, format, signal), format, signal);
  }
}

@Controller('admin/export')
@Require('export.manage')
class ExportSettingsController {
  constructor(@Inject(ExportConfiguration) private readonly settings: ExportConfiguration) {}

  @Get()
  @ApiResponse(exportSettingsSchema)
  read() {
    return this.settings.read();
  }

  @Patch()
  @ApiResponse(exportSettingsSchema)
  @ApiAdditionalResponse(409)
  update(@ApiBody(exportSettingsPatchSchema) input: unknown) {
    return this.settings.update(parse(exportSettingsPatchSchema, input));
  }
}

@Module({imports: [QueryModule, IssuesModule], controllers: [IssueExportController, ExportSettingsController, ExportJobsController],
  providers: [IssueExports, ExportConfiguration, ...exportJobProviders]})
export class featureModule {}

export * from './analytics';

export {requireLiveExportActor} from './credential';
