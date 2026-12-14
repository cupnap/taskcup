import {Controller, Header, HttpCode, Inject, Post, Req, UseFilters} from '@nestjs/common';
import {bulkSelectionPreviewSchema, bulkSelectionSchema} from '@taskcup/shared';
import {z} from 'zod';
import {parse, ReadOnly, Require, type ActorRequest} from '../../core';
import {ApiDocumentBody, ApiQuery, ApiResponse} from '../../core/api-schema';
import {ClientSignal, QueryBusyFilter} from '../query';
import {BulkSelections} from './selection';

const empty = z.object({}).strict();

@Controller('bulk')
@UseFilters(QueryBusyFilter)
export class BulkSelectionController {
  constructor(@Inject(BulkSelections) private readonly selections: BulkSelections) {}

  @Post('selection')
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @ReadOnly()
  @Require('bulk.view')
  @ApiResponse(bulkSelectionPreviewSchema)
  preview(@Req() req: ActorRequest, @ApiDocumentBody(bulkSelectionSchema) body: unknown,
    @ApiQuery(empty) query: unknown, @ClientSignal() signal: AbortSignal) {
    parse(empty,query);
    return this.selections.preview(req.actor,parse(bulkSelectionSchema,body),signal);
  }
}
