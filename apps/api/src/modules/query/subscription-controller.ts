import {Controller, Delete, Get, HttpCode, Inject, Patch, Post, Put, Req} from '@nestjs/common';
import {taskcupPipeline,
  filterSubscriptionCreateSchema, filterSubscriptionRunSchema, filterSubscriptionSchema,
  ownedFilterSubscriptionSchema, receivedFilterSubscriptionSchema, filterSubscriptionUpdateSchema, filterSubscriptionVersionSchema, idSchema, pageResultSchema, pageSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse, ApiSecurity} from '../../core/api-schema';
import {FilterSubscriptions} from './subscriptions';

const emptyQuery = z.object({}).strict();
const deleteQuery = emptyQuery.extend({
  version: taskcupPipeline(taskcupPipeline(z.string().regex(/^[0-9]{1,10}$/).transform(Number)).pipe(filterSubscriptionVersionSchema.shape.version)),
});

@Controller('query/subscriptions')
@Require('query.subscriptions.read')
@ApiSecurity({cookieAuth:[]}, {bearerAuth:[]})
export class OwnedFilterSubscriptionsController {
  constructor(@Inject(FilterSubscriptions) private readonly subscriptions: FilterSubscriptions) {}

  @Get()
  @ApiResponse(pageResultSchema(ownedFilterSubscriptionSchema))
  list(@Req() req:ActorRequest,@ApiQuery(pageSchema) query:unknown) {
    return this.subscriptions.listMine(req.actor,parse(pageSchema,query));
  }

  @Get('received')
  @ApiResponse(pageResultSchema(receivedFilterSubscriptionSchema))
  received(@Req() req:ActorRequest,@ApiQuery(pageSchema) query:unknown) {
    return this.subscriptions.listReceived(req.actor,parse(pageSchema,query));
  }

  @Put('received/:subscriptionId/opt-out')
  @Require('query.subscriptions.write')
  @UnscopedParams('subscriptionId')
  @HttpCode(204)
  optOut(@Req() req:ActorRequest,@ApiParam('subscriptionId',idSchema) id:string,
    @ApiQuery(emptyQuery) query:unknown) {
    parse(emptyQuery,query);
    parse(emptyQuery,req.body??{});
    return this.subscriptions.setGroupOptOut(req.actor,parse(idSchema,id),true);
  }

  @Delete('received/:subscriptionId/opt-out')
  @Require('query.subscriptions.write')
  @UnscopedParams('subscriptionId')
  @HttpCode(204)
  optIn(@Req() req:ActorRequest,@ApiParam('subscriptionId',idSchema) id:string,
    @ApiQuery(emptyQuery) query:unknown) {
    parse(emptyQuery,query);
    parse(emptyQuery,req.body??{});
    return this.subscriptions.setGroupOptOut(req.actor,parse(idSchema,id),false);
  }
}

@Controller('query/filters/:filterId/subscriptions')
@Require('query.subscriptions.read')
@ApiSecurity({cookieAuth:[]}, {bearerAuth:[]})
export class FilterSubscriptionsController {
  constructor(@Inject(FilterSubscriptions) private readonly subscriptions: FilterSubscriptions) {}

  @Get()
  @UnscopedParams('filterId')
  @ApiResponse(pageResultSchema(filterSubscriptionSchema))
  list(@Req() req: ActorRequest, @ApiParam('filterId', idSchema) filterId: string, @ApiQuery(pageSchema) query: unknown) {
    return this.subscriptions.list(req.actor, parse(idSchema, filterId), parse(pageSchema, query));
  }

  @Post()
  @Require('query.subscriptions.write')
  @UnscopedParams('filterId')
  @ApiResponse(filterSubscriptionSchema)
  create(@Req() req: ActorRequest, @ApiParam('filterId', idSchema) filterId: string,
    @ApiBody(filterSubscriptionCreateSchema) body: unknown, @ApiQuery(emptyQuery) query: unknown,
  ) {
    parse(emptyQuery, query);
    return this.subscriptions.create(req.actor, parse(idSchema, filterId), parse(filterSubscriptionCreateSchema, body));
  }

  @Get(':subscriptionId')
  @UnscopedParams('filterId', 'subscriptionId')
  @ApiResponse(filterSubscriptionSchema)
  detail(@Req() req: ActorRequest, @ApiParam('filterId', idSchema) filterId: string,
    @ApiParam('subscriptionId', idSchema) id: string, @ApiQuery(emptyQuery) query: unknown,
  ) {
    parse(emptyQuery, query);
    return this.subscriptions.detail(req.actor, parse(idSchema, filterId), parse(idSchema, id));
  }

  @Patch(':subscriptionId')
  @Require('query.subscriptions.write')
  @UnscopedParams('filterId', 'subscriptionId')
  @ApiResponse(filterSubscriptionSchema)
  @ApiAdditionalResponse(409)
  update(@Req() req: ActorRequest, @ApiParam('filterId', idSchema) filterId: string,
    @ApiParam('subscriptionId', idSchema) id: string,
    @ApiBody(filterSubscriptionUpdateSchema) body: unknown, @ApiQuery(emptyQuery) query: unknown,
  ) {
    parse(emptyQuery, query);
    return this.subscriptions.update(req.actor, parse(idSchema, filterId), parse(idSchema, id), parse(filterSubscriptionUpdateSchema, body));
  }

  @Delete(':subscriptionId')
  @Require('query.subscriptions.write')
  @UnscopedParams('filterId', 'subscriptionId')
  @HttpCode(204)
  @ApiAdditionalResponse(409)
  delete(@Req() req: ActorRequest, @ApiParam('filterId', idSchema) filterId: string,
    @ApiParam('subscriptionId', idSchema) id: string, @ApiQuery(deleteQuery) query: unknown,
  ) {
    const {version} = parse(deleteQuery, query);
    return this.subscriptions.delete(req.actor, parse(idSchema, filterId), parse(idSchema, id), version);
  }

  @Post(':subscriptionId/resume')
  @Require('query.subscriptions.write')
  @UnscopedParams('filterId', 'subscriptionId')
  @HttpCode(200)
  @ApiResponse(filterSubscriptionSchema)
  @ApiAdditionalResponse(409)
  resume(@Req() req:ActorRequest,@ApiParam('filterId',idSchema) filterId:string,
    @ApiParam('subscriptionId',idSchema) id:string,
    @ApiBody(filterSubscriptionVersionSchema) body:unknown,@ApiQuery(emptyQuery) query:unknown) {
    parse(emptyQuery,query);
    const {version} = parse(filterSubscriptionVersionSchema,body);
    return this.subscriptions.resume(req.actor,parse(idSchema,filterId),parse(idSchema,id),version);
  }

  @Post(':subscriptionId/run')
  @Require('query.subscriptions.write')
  @UnscopedParams('filterId', 'subscriptionId')
  @HttpCode(202)
  @ApiResponse(filterSubscriptionRunSchema)
  @ApiAdditionalResponse(409)
  run(@Req() req: ActorRequest, @ApiParam('filterId', idSchema) filterId: string,
    @ApiParam('subscriptionId', idSchema) id: string,
    @ApiBody(filterSubscriptionVersionSchema) body: unknown, @ApiQuery(emptyQuery) query: unknown,
  ) {
    parse(emptyQuery, query);
    const {version} = parse(filterSubscriptionVersionSchema, body);
    return this.subscriptions.run(req.actor, parse(idSchema, filterId), parse(idSchema, id), version);
  }
}
