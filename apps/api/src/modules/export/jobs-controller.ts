import {Controller, Delete, Get, Header, HttpCode, Inject, Post, Req, Res, StreamableFile, UseFilters} from '@nestjs/common';
import {exportMedia, idSchema, issueExportJobSchema, pageResultSchema, pageSchema, searchExportSchema} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {chargeRead, ManualReadQuota} from '../../core/api-admission';
import {ApiAdditionalResponse, ApiBody, ApiMediaType, ApiParam, ApiQuery, ApiResponse, ApiResponseMedia} from '../../core/api-schema';
import {ClientSignal, QueryBusyFilter} from '../query';
import {ExportJobs} from './jobs';
import {ExportJobDownloads} from './job-download';
import {ExportFileExpiry, ExportJobRetention, ExportJobWorker} from './job-worker';

const empty = z.object({}).strict();
const fileMedia = Object.fromEntries(Object.values(exportMedia).map(({type}) => [type, z.string().describe('Export file')]));
export const exportJobProviders = [ExportJobs, ExportJobDownloads, ExportJobWorker, ExportJobRetention, ExportFileExpiry];

@Controller('export/jobs')
@Require('export.jobs')
@UseFilters(QueryBusyFilter)
export class ExportJobsController {
  constructor(
    @Inject(ExportJobs) private readonly jobs: ExportJobs,
    @Inject(ExportJobDownloads) private readonly downloads: ExportJobDownloads,
  ) {}

  @Post()
  @HttpCode(202)
  @Header('Cache-Control', 'private, no-store')
  @ApiResponse(issueExportJobSchema)
  @ApiAdditionalResponse(400, 403, 404, 422, 429)
  enqueue(@Req() req: ActorRequest, @ApiBody(searchExportSchema) body: unknown,
    @ApiQuery(empty) query: unknown, @ClientSignal() signal: AbortSignal) {
    parse(empty, query);
    return this.jobs.enqueue(req.actor, parse(searchExportSchema, body), signal);
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @ApiResponse(pageResultSchema(issueExportJobSchema))
  list(@Req() req: ActorRequest, @ApiQuery(pageSchema) query: unknown) {
    return this.jobs.list(req.actor, parse(pageSchema, query));
  }

  @Get(':jobId')
  @Header('Cache-Control', 'private, no-store')
  @UnscopedParams('jobId')
  @ApiResponse(issueExportJobSchema)
  @ApiAdditionalResponse(400, 404)
  read(@Req() req: ActorRequest, @ApiParam('jobId', idSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.jobs.read(req.actor, parse(idSchema, id));
  }

  @Delete(':jobId')
  @Header('Cache-Control', 'private, no-store')
  @UnscopedParams('jobId')
  @ApiResponse(issueExportJobSchema)
  @ApiAdditionalResponse(400, 404)
  cancel(@Req() req: ActorRequest, @ApiParam('jobId', idSchema) id: unknown, @ApiQuery(empty) query: unknown,
    @ApiBody(empty.optional()) body: unknown) {
    parse(empty, query);
    parse(empty.optional(), body);
    return this.jobs.cancel(req.actor, parse(idSchema, id));
  }

  @Get(':jobId/file')
  @ManualReadQuota()
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
  @UnscopedParams('jobId')
  @ApiMediaType(exportMedia.csv.type)
  @ApiResponseMedia(fileMedia)
  @ApiAdditionalResponse(400, 403, 404, 409, 422, 429)
  async file(@Req() req: ActorRequest, @Res({passthrough: true}) res: Response,
    @ApiParam('jobId', idSchema) id: unknown, @ApiQuery(empty) query: unknown, @ClientSignal() signal: AbortSignal) {
    parse(empty, query);
    const jobId = parse(idSchema, id);
    const result = await chargeRead(req,()=>this.downloads.open(req,jobId,signal),{
      rows: value=>value.rows, dispose: value=>value.file.close(),
    });
    const {type, extension} = exportMedia[result.format];
    res.setHeader('X-Taskcup-Export-Scope', result.scope);
    return new StreamableFile(result.file.createReadStream({start: 0}), {
      type: ['docx', 'xlsx', 'pdf'].includes(extension) ? type : type + '; charset=utf-8',
      disposition: 'attachment; filename="' + result.filename + '.' + extension + '"',
    });
  }
}
