import {Controller, Get, Inject, Req, UseFilters} from '@nestjs/common';
import {taskcupPipeline,
  idSchema, pageResultSchema, pageSchema, planDependencySchema, planGroupingFieldsSchema, planGroupingSchema,
  planWorkItemSchema, planWorkSummarySchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {ClientSignal, QueryBusyFilter} from '../query';
import {PlanWorkItems} from './work-items';

const empty = z.object({}).strict();
const scenarioQuery = empty.extend({scenarioId:idSchema.optional()});
const planPageQuery = pageSchema.extend(scenarioQuery.shape);
const planItemsQuery = planPageQuery.extend({
  sort:z.enum(['key','title','targetStart','targetEnd','estimate','status']).optional(),
  direction:z.enum(['asc','desc']).optional(),
  showCompleted:taskcupPipeline(z.enum(['true','false']).transform(value => value === 'true')).optional(),
  groupBy:planGroupingSchema.optional(),
  colorBy:planGroupingSchema.optional(),
});
export type PlanPage = z.output<typeof planPageQuery>;
export type ItemPage = z.output<typeof planItemsQuery>;

@UseFilters(QueryBusyFilter)
@Controller('plans/:planId')
@Require('plans.view')
export class PlanWorkItemsController {
  constructor(@Inject(PlanWorkItems) private readonly items: PlanWorkItems) {}

  @Get('grouping-fields')
  @UnscopedParams('planId')
  @ApiResponse(planGroupingFieldsSchema)
  @ApiAdditionalResponse(400,404,429)
  groupingFields(@Req() req:ActorRequest,@ApiParam('planId',idSchema) id:unknown,
    @ApiQuery(empty) query:unknown,@ClientSignal() signal:AbortSignal) {
    parse(empty,query);
    return this.items.groupingFields(req.actor,parse(idSchema,id),signal);
  }

  @Get('items')
  @UnscopedParams('planId')
  @ApiResponse(pageResultSchema(planWorkItemSchema))
  @ApiAdditionalResponse(400,404,422,429)
  list(@Req() req: ActorRequest,@ApiParam('planId',idSchema) id: unknown,@ApiQuery(planItemsQuery) query: unknown,
    @ClientSignal() signal: AbortSignal) {
    return this.items.page(req.actor,parse(idSchema,id),parse(planItemsQuery,query),signal);
  }

  @Get('dependencies')
  @UnscopedParams('planId')
  @ApiResponse(pageResultSchema(planDependencySchema))
  @ApiAdditionalResponse(400,404,422,429)
  dependencies(@Req() req: ActorRequest,@ApiParam('planId',idSchema) id: unknown,@ApiQuery(planPageQuery) query: unknown,
    @ClientSignal() signal: AbortSignal) {
    return this.items.dependencies(req.actor,parse(idSchema,id),parse(planPageQuery,query),signal);
  }

  @Get('summary')
  @UnscopedParams('planId')
  @ApiResponse(planWorkSummarySchema)
  @ApiAdditionalResponse(400,404,422,429)
  summary(@Req() req: ActorRequest,@ApiParam('planId',idSchema) id: unknown,@ApiQuery(scenarioQuery) query: unknown,
    @ClientSignal() signal: AbortSignal) {
    return this.items.summary(req.actor,parse(idSchema,id),parse(scenarioQuery,query).scenarioId,signal);
  }
}
