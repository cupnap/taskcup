import {Controller, Delete, Get, Header, HttpCode, Inject, Module, Param, Post, Put, Req} from '@nestjs/common';
import {
  idSchema, importPreviewRequestSchema, importPreviewSchema, importSavedMappingDeleteSchema, importSavedMappingInputSchema,
  importSavedMappingPageSchema, importSavedMappingSchema, importSavedMappingUpdateSchema, pageSchema,
} from '@taskcup/shared';
import {parse, ReadOnly, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {featureModule as IssuesModule} from '../issues';
import {featureModule as BoardsModule} from '../boards';
import {featureModule as ComponentsModule} from '../components';
import {InvitesModule} from '../invites';
import {featureModule as MembersModule} from '../members';
import {ProjectsModule} from '../projects';
import {featureModule as ReleasesModule} from '../releases';
import {featureModule as WorklogModule} from '../worklog';
import {SecretsModule} from '../secrets';
import {Imports} from './service';
import {ImportJobs} from './jobs';
import {ImportUpload,ProjectImportJobs,SystemImportJobs} from './job-routes';
import {ImportParser} from './parser';
import {ImportWriter} from './writer';
import {ImportCatalogue} from './writer-catalogue';
import {ImportRetention,ImportWorker} from './worker';
import {ImportAttachments} from './attachment';
import {ImportProviderConnections,ImportProviderRetention} from './provider-connections';
import {ProjectImportProviders,SystemImportProviders} from './provider-routes';

@Require('import.project','projectId')
@Controller('projects/:projectId/imports')
class ProjectImportController {
  constructor(@Inject(Imports) private readonly imports: Imports) {}

  @Post('preview') @HttpCode(200) @ReadOnly() @Header('Cache-Control','no-store') @ApiResponse(importPreviewSchema) @ApiAdditionalResponse(429,503)
  preview(@Req() req: ActorRequest, @Param('projectId') project: string, @ApiBody(importPreviewRequestSchema) body: unknown) {
    return this.imports.preview(req.actor,project,body);
  }

  @Get('mappings') @Header('Cache-Control','no-store') @ApiResponse(importSavedMappingPageSchema)
  list(@Req() req: ActorRequest, @Param('projectId') project: string, @ApiQuery(pageSchema) query: unknown) {
    return this.imports.list(req.actor,project,query);
  }

  @Post('mappings') @ApiResponse(importSavedMappingSchema) @ApiAdditionalResponse(409)
  create(@Req() req: ActorRequest, @Param('projectId') project: string, @ApiBody(importSavedMappingInputSchema) body: unknown) {
    return this.imports.create(req.actor,project,body);
  }

  @Put('mappings/:mappingId') @UnscopedParams('mappingId') @ApiResponse(importSavedMappingSchema) @ApiAdditionalResponse(409)
  update(@Req() req: ActorRequest, @Param('projectId') project: string, @ApiParam('mappingId',idSchema) id: string,
    @ApiBody(importSavedMappingUpdateSchema) body: unknown) {
    return this.imports.update(req.actor,project,parse(idSchema,id),body);
  }

  @Delete('mappings/:mappingId') @UnscopedParams('mappingId') @HttpCode(204) @ApiAdditionalResponse(409)
  remove(@Req() req: ActorRequest, @Param('projectId') project: string, @ApiParam('mappingId',idSchema) id: string,
    @ApiQuery(importSavedMappingDeleteSchema) query: unknown) {
    return this.imports.remove(req.actor,project,parse(idSchema,id),query);
  }
}

@Require('import.system')
@Controller('imports')
class SystemImportController {
  constructor(@Inject(Imports) private readonly imports: Imports) {}

  @Post('preview') @HttpCode(200) @ReadOnly() @Header('Cache-Control','no-store') @ApiResponse(importPreviewSchema) @ApiAdditionalResponse(429,503)
  preview(@Req() req: ActorRequest, @ApiBody(importPreviewRequestSchema) body: unknown) {
    return this.imports.preview(req.actor,null,body);
  }

  @Get('mappings') @Header('Cache-Control','no-store') @ApiResponse(importSavedMappingPageSchema)
  list(@Req() req: ActorRequest, @ApiQuery(pageSchema) query: unknown) {
    return this.imports.list(req.actor,null,query);
  }

  @Post('mappings') @ApiResponse(importSavedMappingSchema) @ApiAdditionalResponse(409)
  create(@Req() req: ActorRequest, @ApiBody(importSavedMappingInputSchema) body: unknown) {
    return this.imports.create(req.actor,null,body);
  }

  @Put('mappings/:mappingId') @UnscopedParams('mappingId') @ApiResponse(importSavedMappingSchema) @ApiAdditionalResponse(409)
  update(@Req() req: ActorRequest, @ApiParam('mappingId',idSchema) id: string, @ApiBody(importSavedMappingUpdateSchema) body: unknown) {
    return this.imports.update(req.actor,null,parse(idSchema,id),body);
  }

  @Delete('mappings/:mappingId') @UnscopedParams('mappingId') @HttpCode(204) @ApiAdditionalResponse(409)
  remove(@Req() req: ActorRequest, @ApiParam('mappingId',idSchema) id: string, @ApiQuery(importSavedMappingDeleteSchema) query: unknown) {
    return this.imports.remove(req.actor,null,parse(idSchema,id),query);
  }
}

@Module({
  imports:[IssuesModule,BoardsModule,ComponentsModule,InvitesModule,MembersModule,ProjectsModule,ReleasesModule,WorklogModule,SecretsModule],
  controllers:[ProjectImportController,SystemImportController,ProjectImportJobs,SystemImportJobs,ProjectImportProviders,SystemImportProviders],
  providers:[Imports,ImportJobs,ImportUpload,ImportParser,ImportCatalogue,ImportWriter,ImportWorker,ImportRetention,ImportAttachments,
    ImportProviderConnections,ImportProviderRetention],
})
export class featureModule {}
