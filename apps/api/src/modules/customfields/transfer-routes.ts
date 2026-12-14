import {Controller, Get, HttpCode, Inject, Post, Req} from '@nestjs/common';
import {
  customFieldTransferRequestSchema, customFieldTransferSchema, idSchema, pageResultSchema, pageSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {CustomFieldDefinitions} from './definitions';
import {CustomFieldTransfers} from './transfer';

const empty = z.object({}).strict();
const transfersPage = pageResultSchema(customFieldTransferSchema);

@Controller('projects/:projectId/custom-fields')
@Require('customfields.manage', 'projectId')
export class ProjectFieldTransfers {
  constructor(
    @Inject(CustomFieldDefinitions) private readonly definitions: CustomFieldDefinitions,
    @Inject(CustomFieldTransfers) private readonly transfers: CustomFieldTransfers,
  ) {}

  @Post(':projectFieldId/transfers')
  @HttpCode(202)
  @ApiResponse(customFieldTransferSchema)
  async start(
    @Req() request: ActorRequest,
    @ApiParam('projectId', idSchema) projectId: string,
    @ApiParam('projectFieldId', idSchema) fieldId: string,
    @ApiBody(customFieldTransferRequestSchema) body: unknown,
    @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    const job = await this.definitions.startTransfer(request.actor, projectId, fieldId, body);
    return this.transfers.status(request.actor, projectId, job.id);
  }

  @Get('transfers')
  @ApiResponse(transfersPage)
  list(@ApiParam('projectId', idSchema) projectId: string, @ApiQuery(pageSchema) query: unknown) {
    return this.transfers.list(projectId, query);
  }

  @Get('transfers/:fieldTransferId')
  @UnscopedParams('fieldTransferId')
  @ApiResponse(customFieldTransferSchema)
  status(
    @Req() request: ActorRequest,
    @ApiParam('projectId', idSchema) projectId: string,
    @ApiParam('fieldTransferId', idSchema) transferId: string,
    @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.transfers.status(request.actor, projectId, parse(idSchema, transferId));
  }

  @Post('transfers/:fieldTransferId/retry')
  @UnscopedParams('fieldTransferId')
  @HttpCode(202)
  @ApiResponse(customFieldTransferSchema)
  retry(
    @Req() request: ActorRequest,
    @ApiParam('projectId', idSchema) projectId: string,
    @ApiParam('fieldTransferId', idSchema) transferId: string,
    @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.transfers.retry(request.actor, projectId, parse(idSchema, transferId));
  }
}

@Controller('custom-fields')
@Require('customfields.global')
export class GlobalFieldTransfers {
  constructor(
    @Inject(CustomFieldDefinitions) private readonly definitions: CustomFieldDefinitions,
    @Inject(CustomFieldTransfers) private readonly transfers: CustomFieldTransfers,
  ) {}

  @Post(':globalFieldId/transfers')
  @UnscopedParams('globalFieldId')
  @HttpCode(202)
  @ApiResponse(customFieldTransferSchema)
  async start(
    @Req() request: ActorRequest,
    @ApiParam('globalFieldId', idSchema) fieldId: string,
    @ApiBody(customFieldTransferRequestSchema) body: unknown,
    @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    const job = await this.definitions.startTransfer(request.actor, null, fieldId, body);
    return this.transfers.status(request.actor, null, job.id);
  }

  @Get('transfers')
  @ApiResponse(transfersPage)
  list(@ApiQuery(pageSchema) query: unknown) {
    return this.transfers.list(null, query);
  }

  @Get('transfers/:fieldTransferId')
  @UnscopedParams('fieldTransferId')
  @ApiResponse(customFieldTransferSchema)
  status(@Req() request: ActorRequest, @ApiParam('fieldTransferId', idSchema) transferId: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.transfers.status(request.actor, null, parse(idSchema, transferId));
  }

  @Post('transfers/:fieldTransferId/retry')
  @UnscopedParams('fieldTransferId')
  @HttpCode(202)
  @ApiResponse(customFieldTransferSchema)
  retry(@Req() request: ActorRequest, @ApiParam('fieldTransferId', idSchema) transferId: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.transfers.retry(request.actor, null, parse(idSchema, transferId));
  }
}
