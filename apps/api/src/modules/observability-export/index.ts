import { Controller, Delete, Get, Header, Inject, Module, Post, Req } from '@nestjs/common';
import { idSchema, observabilityExportQuerySchema, observabilityExportRequestSchema, observabilityExportSchema, pageResultSchema } from '@taskcup/shared';
import { z } from 'zod';
import { Require, UnscopedParams, type ActorRequest } from '../../core';
import { HeadSkipsRead, ManualReadQuota } from '../../core/api-admission';
import { ApiAdditionalResponse, ApiBody, ApiMediaType, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { ClientSignal } from '../query';
import { ExportDownload } from './download';
import { ExportStore } from './store';
import { ExportRetention, ExportWorker } from './worker';

@Controller('admin/observability/exports')
@Require('observability.export')
class ExportsController {
  constructor(@Inject(ExportStore) private readonly store: ExportStore, @Inject(ExportDownload) private readonly files: ExportDownload) {}

  @Get() @Header('Cache-Control','no-store')
  @ApiResponse(pageResultSchema(observabilityExportSchema))
  list(@Req() req: ActorRequest, @ApiQuery(observabilityExportQuerySchema) input: unknown) {
    return this.store.list(req.actor,input);
  }

  @Post() @Header('Cache-Control','no-store')
  @ApiResponse(observabilityExportSchema)
  create(@Req() req: ActorRequest, @ApiBody(observabilityExportRequestSchema) input: unknown) {
    return this.store.create(req.actor,input);
  }

  @Get(':exportId') @UnscopedParams('exportId') @Header('Cache-Control','no-store')
  @ApiResponse(observabilityExportSchema)
  get(@Req() req: ActorRequest, @ApiParam('exportId',idSchema) id: string) {
    return this.store.get(req.actor,id);
  }

  @Delete(':exportId') @UnscopedParams('exportId') @Header('Cache-Control','no-store')
  @ApiResponse(observabilityExportSchema) @ApiAdditionalResponse(409)
  cancel(@Req() req: ActorRequest, @ApiParam('exportId',idSchema) id: string) {
    return this.store.cancel(req.actor,id);
  }

  @Get(':exportId/download') @UnscopedParams('exportId') @Header('Cache-Control','no-store')
  @ApiMediaType('text/csv') @ApiResponse(z.string()) @ApiAdditionalResponse(409)
  @ManualReadQuota() @HeadSkipsRead()
  download(@Req() req: ActorRequest, @ApiParam('exportId',idSchema) id: string, @ClientSignal() signal: AbortSignal) {
    return this.files.download(req,id,signal);
  }
}

@Module({controllers:[ExportsController],providers:[ExportStore,ExportWorker,ExportDownload,ExportRetention]})
export class featureModule {}
