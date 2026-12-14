import { Controller, Get, Inject, Param, Post, Req } from '@nestjs/common';
import {
  idSchema, pageResultSchema, webhookDeliveryActionSchema, webhookDeliveryDetailSchema,
  webhookDeliveryListSchema, webhookDeliverySchema,
} from '@taskcup/shared';
import { parse, Require, UnscopedParams, type ActorRequest } from '../../core';
import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { WebhookJournal } from './journal';

abstract class JournalController {
  constructor(@Inject(WebhookJournal) private readonly journal: WebhookJournal) {}

  @Get('deliveries')
  @UnscopedParams('webhookId')
  @ApiResponse(pageResultSchema(webhookDeliverySchema))
  list(
    @Req() req: ActorRequest, @Param('projectId') project: string | undefined,
    @ApiParam('webhookId',idSchema) hook: unknown, @ApiQuery(webhookDeliveryListSchema) query: unknown,
  ) {
    return this.journal.list(req.actor,project ?? null,parse(idSchema,hook),parse(webhookDeliveryListSchema,query));
  }

  @Get('deliveries/:deliveryId')
  @UnscopedParams('webhookId','deliveryId')
  @ApiResponse(webhookDeliveryDetailSchema)
  detail(
    @Req() req: ActorRequest, @Param('projectId') project: string | undefined,
    @ApiParam('webhookId',idSchema) hook: unknown, @ApiParam('deliveryId',idSchema) delivery: unknown,
  ) {
    return this.journal.detail(req.actor,project ?? null,parse(idSchema,hook),parse(idSchema,delivery));
  }

  @Post('deliveries/:deliveryId/retry')
  @UnscopedParams('webhookId','deliveryId')
  @ApiResponse(webhookDeliverySchema)
  retry(
    @Req() req: ActorRequest, @Param('projectId') project: string | undefined,
    @ApiParam('webhookId',idSchema) hook: unknown, @ApiParam('deliveryId',idSchema) delivery: unknown,
    @ApiBody(webhookDeliveryActionSchema) body: unknown,
  ) {
    parse(webhookDeliveryActionSchema,body);
    return this.journal.retry(req.actor,project ?? null,parse(idSchema,hook),parse(idSchema,delivery));
  }

  @Post('test')
  @UnscopedParams('webhookId')
  @ApiResponse(webhookDeliverySchema)
  test(
    @Req() req: ActorRequest, @Param('projectId') project: string | undefined,
    @ApiParam('webhookId',idSchema) hook: unknown, @ApiBody(webhookDeliveryActionSchema) body: unknown,
  ) {
    parse(webhookDeliveryActionSchema,body);
    return this.journal.test(req.actor,project ?? null,parse(idSchema,hook));
  }
}

@Controller('admin/webhooks/:webhookId')
@Require('webhook.manage')
export class GlobalWebhookJournal extends JournalController {}

@Controller('projects/:projectId/webhooks/:webhookId')
@Require('webhook.project.manage','projectId')
export class ProjectWebhookJournal extends JournalController {}
