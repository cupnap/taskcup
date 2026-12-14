import {Controller, Delete, Get, Header, HttpCode, Inject, Post, Req} from '@nestjs/common';
import {
  idSchema,importConnectionInputSchema,importConnectionSchema,importJobSchema,
  importProviderSourcePageSchema,importProviderSourceQuerySchema,importRemoteJobInputSchema,
} from '@taskcup/shared';
import {parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {ImportProviderConnections} from './provider-connections';

function scope(request:ActorRequest) {
  return request.params.projectId === undefined ? null : parse(idSchema,request.params.projectId).toLowerCase();
}

class ProviderRoutes {
  constructor(protected readonly connections:ImportProviderConnections) {}

  @Post('connections') @Header('Cache-Control','no-store') @ApiResponse(importConnectionSchema)
  create(@Req() request:ActorRequest,@ApiBody(importConnectionInputSchema) body:unknown) {
    return this.connections.create(request.actor,scope(request),body);
  }

  @Get('connections/:connectionId/sources') @UnscopedParams('connectionId') @Header('Cache-Control','no-store')
  @ApiResponse(importProviderSourcePageSchema) @ApiAdditionalResponse(424)
  sources(@Req() request:ActorRequest,@ApiParam('connectionId',idSchema) id:string,
    @ApiQuery(importProviderSourceQuerySchema) query:unknown) {
    return this.connections.sources(request.actor,scope(request),parse(idSchema,id),query);
  }

  @Delete('connections/:connectionId') @UnscopedParams('connectionId') @HttpCode(204)
  remove(@Req() request:ActorRequest,@ApiParam('connectionId',idSchema) id:string) {
    return this.connections.remove(request.actor,scope(request),parse(idSchema,id));
  }

  @Post('jobs/remote') @HttpCode(202) @ApiResponse(importJobSchema) @ApiAdditionalResponse(429)
  submit(@Req() request:ActorRequest,@ApiBody(importRemoteJobInputSchema) body:unknown) {
    return this.connections.submit(request.actor,scope(request),body);
  }
}

@Controller('projects/:projectId/imports')
@Require('import.project','projectId')
export class ProjectImportProviders extends ProviderRoutes {
  constructor(@Inject(ImportProviderConnections) connections:ImportProviderConnections) { super(connections); }
}

@Controller('imports')
@Require('import.system')
export class SystemImportProviders extends ProviderRoutes {
  constructor(@Inject(ImportProviderConnections) connections:ImportProviderConnections) { super(connections); }
}
