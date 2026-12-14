import { Controller, Delete, Get, Header, HttpCode, Inject, Module } from '@nestjs/common';
import { clusterStatusSchema, idSchema } from '@taskcup/shared';
import { z } from 'zod';
import { parse, Require, UnscopedParams } from '../../core';
import { ApiAdditionalResponse, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { ClusterMembership } from '../../core/cluster';

const empty = z.object({}).strict();

@Controller('admin/cluster')
class ClusterController {
  constructor(@Inject(ClusterMembership) private readonly cluster: ClusterMembership) {}

  @Get() @Require('cluster.view') @Header('Cache-Control','no-store')
  @ApiResponse(clusterStatusSchema) @ApiAdditionalResponse(503)
  status(@ApiQuery(empty) input: unknown) {
    parse(empty,input);
    return this.cluster.snapshot();
  }

  @Delete(':nodeId') @Require('cluster.manage') @UnscopedParams('nodeId')
  @HttpCode(204) @ApiAdditionalResponse(404,409)
  forget(@ApiParam('nodeId',idSchema) id:string) {
    return this.cluster.forget(parse(idSchema,id));
  }
}

@Module({controllers:[ClusterController]})
export class featureModule {}
