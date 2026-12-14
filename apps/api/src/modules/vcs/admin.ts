import { Controller, Delete, Get, HttpCode, Inject, Patch, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import {
  idSchema, pageResultSchema, pageSchema, vcsConnectionCreateSchema, vcsConnectionSchema,
  vcsConnectionUpdateSchema, vcsDeliverySchema, vcsProjectMappingSchema, vcsRepositorySchema,
  vcsJobKindSchema,
} from '@taskcup/shared';
import { Database, parse, Require, UnscopedParams } from '../../core';
import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { VcsConnections, missingConnection, queueVcsJob } from './connections';
import type { VcsJobKind } from '@taskcup/shared';

@Require('vcs.manage')
@Controller('vcs/connections')
export class VcsAdminController {
  constructor(
    @Inject(VcsConnections) private readonly connections:VcsConnections,
    @Inject(Database) private readonly db:Database,
  ) {}

  @Get()
  @ApiResponse(pageResultSchema(vcsConnectionSchema))
  list(@ApiQuery(pageSchema) page:unknown) { return this.connections.list(parse(pageSchema,page)); }

  @Post()
  @ApiResponse(vcsConnectionSchema)
  create(@ApiBody(vcsConnectionCreateSchema) body:unknown) { return this.connections.create(body); }

  @Get(':id')
  @UnscopedParams('id')
  @ApiResponse(vcsConnectionSchema)
  get(@ApiParam('id',idSchema) id:string) { return this.connections.get(parse(idSchema,id)); }

  @Patch(':id')
  @UnscopedParams('id')
  @ApiResponse(vcsConnectionSchema)
  update(@ApiParam('id',idSchema) id:string, @ApiBody(vcsConnectionUpdateSchema) body:unknown) {
    return this.connections.update(parse(idSchema,id),body);
  }

  @Delete(':id')
  @UnscopedParams('id')
  @HttpCode(204)
  remove(@ApiParam('id',idSchema) id:string) { return this.connections.delete(parse(idSchema,id)); }

  @Get(':id/repositories')
  @UnscopedParams('id')
  @ApiResponse(pageResultSchema(vcsRepositorySchema))
  repositories(@ApiParam('id',idSchema) id:string, @ApiQuery(pageSchema) page:unknown) {
    return this.connections.repositories(parse(idSchema,id),parse(pageSchema,page));
  }

  @Put(':id/repositories/:repositoryId/projects')
  @UnscopedParams('id','repositoryId')
  @ApiResponse(vcsRepositorySchema)
  map(
    @ApiParam('id',idSchema) id:string,
    @ApiParam('repositoryId',idSchema) repositoryId:string,
    @ApiBody(vcsProjectMappingSchema) body:unknown,
  ) {
    return this.connections.map(parse(idSchema,id),parse(idSchema,repositoryId),body);
  }

  @Get(':id/events')
  @UnscopedParams('id')
  @ApiResponse(pageResultSchema(vcsDeliverySchema))
  events(@ApiParam('id',idSchema) id:string, @ApiQuery(pageSchema) page:unknown) {
    return this.connections.deliveries(parse(idSchema,id),parse(pageSchema,page));
  }

  @Post(':id/check')
  @UnscopedParams('id')
  @HttpCode(202)
  @ApiResponse(z.object({id:idSchema,kind:vcsJobKindSchema}))
  check(@ApiParam('id',idSchema) id:string) { return this.enqueue(parse(idSchema,id),'check'); }

  @Post(':id/sync')
  @UnscopedParams('id')
  @HttpCode(202)
  @ApiResponse(z.object({id:idSchema,kind:vcsJobKindSchema}))
  sync(@ApiParam('id',idSchema) id:string) { return this.enqueue(parse(idSchema,id),'sync'); }

  private async enqueue(id:string, kind:VcsJobKind) {
    return this.db.transaction(async ({client}) => {
      if (!await this.connections.config(id,client,true)) throw missingConnection();
      await queueVcsJob(client,id,kind);
      return {id,kind};
    });
  }
}
