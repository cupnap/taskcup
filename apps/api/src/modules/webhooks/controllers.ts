import { Controller, Delete, Get, Header, HttpCode, Inject, Param, Patch, Post, Req } from '@nestjs/common';
import {
  idSchema, pageResultSchema, webhookCreateSchema, webhookIssuedSchema, webhookListSchema, webhookPatchSchema,
  webhookRotateSchema, webhookSubscriptionSchema,
} from '@taskcup/shared';
import { parse, Require, UnscopedParams, type ActorRequest } from '../../core';
import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { WebhookSubscriptions } from './subscriptions';

abstract class WebhookController {
  constructor(@Inject(WebhookSubscriptions) protected readonly subscriptions: WebhookSubscriptions) {}

  @Get()
  @ApiResponse(pageResultSchema(webhookSubscriptionSchema))
  list(@Req() req: ActorRequest, @Param('projectId') projectId: string | undefined, @ApiQuery(webhookListSchema) query: unknown) {
    return this.subscriptions.list(req.actor, projectId ?? null, parse(webhookListSchema, query));
  }

  @Post()
  @Header('Cache-Control','no-store')
  @ApiResponse(webhookIssuedSchema)
  create(@Req() req: ActorRequest, @Param('projectId') projectId: string | undefined, @ApiBody(webhookCreateSchema) input: unknown) {
    return this.subscriptions.create(req.actor, projectId ?? null, parse(webhookCreateSchema, input));
  }

  @Get(':webhookId')
  @UnscopedParams('webhookId')
  @ApiResponse(webhookSubscriptionSchema)
  get(@Req() req: ActorRequest, @Param('projectId') projectId: string | undefined, @ApiParam('webhookId', idSchema) id: unknown) {
    return this.subscriptions.get(req.actor, projectId ?? null, parse(idSchema, id));
  }

  @Patch(':webhookId')
  @UnscopedParams('webhookId')
  @ApiResponse(webhookSubscriptionSchema)
  update(
    @Req() req: ActorRequest, @Param('projectId') projectId: string | undefined, @ApiParam('webhookId', idSchema) id: unknown,
    @ApiBody(webhookPatchSchema) input: unknown,
  ) {
    return this.subscriptions.update(req.actor, projectId ?? null, parse(idSchema, id), parse(webhookPatchSchema, input));
  }

  @Delete(':webhookId')
  @HttpCode(204)
  @UnscopedParams('webhookId')
  remove(@Req() req: ActorRequest, @Param('projectId') projectId: string | undefined, @ApiParam('webhookId', idSchema) id: unknown) {
    return this.subscriptions.remove(req.actor, projectId ?? null, parse(idSchema, id));
  }

  @Post(':webhookId/rotate')
  @Header('Cache-Control','no-store')
  @UnscopedParams('webhookId')
  @ApiResponse(webhookIssuedSchema)
  rotate(
    @Req() req: ActorRequest, @Param('projectId') projectId: string | undefined, @ApiParam('webhookId', idSchema) id: unknown,
    @ApiBody(webhookRotateSchema) input: unknown,
  ) {
    return this.subscriptions.rotate(req.actor, projectId ?? null, parse(idSchema, id), parse(webhookRotateSchema, input ?? {}).overlapSeconds);
  }
}

@Controller('admin/webhooks')
@Require('webhook.manage')
export class GlobalWebhooks extends WebhookController {}

@Controller('projects/:projectId/webhooks')
@Require('webhook.project.manage', 'projectId')
export class ProjectWebhooks extends WebhookController {}
