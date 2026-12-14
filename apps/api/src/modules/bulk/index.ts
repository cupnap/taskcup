import {Controller, Get, Header, HttpCode, Inject, Module, Post, Req, UseFilters} from '@nestjs/common';
import {bulkCreateSchema, bulkFetchSchema, bulkTaskInputSchema, bulkTaskSchema, idSchema} from '@taskcup/shared';
import {z} from 'zod';
import {parse, ReadOnly, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiDocumentBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {featureModule as IssueOpsModule} from '../issue-ops';
import {featureModule as IssuesModule} from '../issues';
import {ClientSignal, QueryBusyFilter, featureModule as QueryModule} from '../query';
import {BulkIssueBatches, bulkCreationResponse, bulkFetchResponse} from './issue-batches';
import {BulkOperationWorker} from './operations';
import {BulkSelections} from './selection';
import {BulkSelectionController} from './selection-controller';
import {RestBulkIssuesController} from './rest-routes';
import {BulkTaskRetention,BulkTasks} from './tasks';

const empty = z.object({}).strict();

@Controller('bulk')
class BulkController {
  constructor(
    @Inject(BulkTasks) private readonly tasks: BulkTasks,
    @Inject(BulkIssueBatches) private readonly batches: BulkIssueBatches,
  ) {}

  @Post('tasks')
  @HttpCode(202)
  @Header('Cache-Control','private, no-store')
  @Require('bulk.change')
  @UseFilters(QueryBusyFilter)
  @ApiResponse(bulkTaskSchema)
  @ApiAdditionalResponse(400,403,404,429)
  enqueue(@Req() req: ActorRequest, @ApiDocumentBody(bulkTaskInputSchema) body: unknown,
    @ApiQuery(empty) query: unknown, @ClientSignal() signal: AbortSignal) {
    parse(empty,query);
    return this.tasks.enqueue(req.actor,parse(bulkTaskInputSchema,body),signal);
  }

  @Get('tasks/:taskId')
  @Header('Cache-Control','private, no-store')
  @UnscopedParams('taskId')
  @Require('bulk.view')
  @ApiResponse(bulkTaskSchema)
  @ApiAdditionalResponse(400,404)
  getTask(@Req() req: ActorRequest, @ApiParam('taskId',idSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.tasks.status(req.actor,parse(idSchema,id));
  }

  @Post('tasks/:taskId/cancel')
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @UnscopedParams('taskId')
  @Require('bulk.change')
  @ApiResponse(bulkTaskSchema)
  @ApiAdditionalResponse(400,404)
  cancel(@Req() req: ActorRequest, @ApiParam('taskId',idSchema) id: unknown, @ApiQuery(empty) query: unknown,
    @ApiBody(empty.optional()) body: unknown) {
    parse(empty,query);
    parse(empty.optional(),body);
    return this.tasks.cancel(req.actor,parse(idSchema,id));
  }

  @Post('create')
  @Header('Cache-Control','private, no-store')
  @Require('bulk.change')
  @ApiResponse(bulkCreationResponse)
  @ApiAdditionalResponse(400,403,409,429)
  async create(@Req() req: ActorRequest, @ApiDocumentBody(bulkCreateSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    const {id,items} = await this.batches.create(req.actor,body);
    return {taskId:id,items};
  }

  @Post('fetch')
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @ReadOnly()
  @Require('bulk.view')
  @ApiResponse(bulkFetchResponse)
  @ApiAdditionalResponse(400)
  fetch(@Req() req: ActorRequest, @ApiBody(bulkFetchSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.batches.fetch(req.actor,parse(bulkFetchSchema,body).issues);
  }
}

@Module({
  imports:[IssuesModule,IssueOpsModule,QueryModule],
  controllers:[BulkController,BulkSelectionController,RestBulkIssuesController],
  providers:[BulkIssueBatches,BulkOperationWorker,BulkSelections,BulkTaskRetention,BulkTasks],
})
export class featureModule {}

export {BulkOperationWorker};
