import { Controller, Delete, Get, HttpCode, Inject, Param, Post, Put, Req } from '@nestjs/common';
import { idSchema, mailHandlerLogSchema, mailHandlerOptionsSchema, mailHandlerSchema, mailHandlerViewSchema,
  pageResultSchema, pageSchema, projectResultSchema } from '@taskcup/shared';
import { z } from 'zod';
import { parse, Require, UnscopedParams, type ActorRequest } from '../../../core';
import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../../core/api-schema';
import { Projects } from '../../projects';
import { MailHandlers } from './settings';

const empty = z.object({}).strict();
const handlerId = ApiParam('mailHandlerId', idSchema);

@Controller('projects/:projectId/mail/handlers')
@Require('mail.manage', 'projectId')
export class MailHandlersController {
  constructor(
    @Inject(MailHandlers) private readonly handlers: MailHandlers,
    @Inject(Projects) private readonly projects: Projects,
  ) {}

  @Get()
  @ApiResponse(pageResultSchema(mailHandlerViewSchema))
  list(@Param('projectId') id: string, @ApiQuery(pageSchema) query: unknown) {
    return this.handlers.list(id, parse(pageSchema, query));
  }

  @Get('context')
  @ApiResponse(projectResultSchema)
  context(@Req() req: ActorRequest, @Param('projectId') id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.projects.detail(req.actor, id, undefined, 'mail.manage');
  }

  @Get('options')
  @ApiResponse(mailHandlerOptionsSchema)
  options(@Req() req: ActorRequest, @Param('projectId') id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.handlers.options(id, req.actor.language);
  }

  @Post()
  @ApiResponse(mailHandlerViewSchema)
  create(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiQuery(empty) query: unknown,
    @ApiBody(mailHandlerSchema) body: unknown) {
    parse(empty, query);
    return this.handlers.save(req.actor, projectId, parse(mailHandlerSchema, body));
  }

  @Put(':mailHandlerId')
  @UnscopedParams('mailHandlerId')
  @ApiResponse(mailHandlerViewSchema)
  update(@Req() req: ActorRequest, @Param('projectId') projectId: string, @handlerId id: string,
    @ApiQuery(empty) query: unknown, @ApiBody(mailHandlerSchema) body: unknown) {
    parse(empty, query);
    return this.handlers.save(req.actor, projectId, parse(mailHandlerSchema, body), parse(idSchema, id));
  }

  @Delete(':mailHandlerId')
  @UnscopedParams('mailHandlerId')
  @HttpCode(204)
  async remove(@Req() req: ActorRequest, @Param('projectId') projectId: string, @handlerId id: string,
    @ApiQuery(empty) query: unknown, @ApiBody(empty) body: unknown) {
    parse(empty, query);
    parse(empty, body ?? {});
    await this.handlers.remove(req.actor, projectId, parse(idSchema, id));
  }

  @Post(':mailHandlerId/check')
  @UnscopedParams('mailHandlerId')
  @HttpCode(202)
  @ApiResponse(z.object({id: idSchema}))
  check(@Req() req: ActorRequest, @Param('projectId') projectId: string, @handlerId id: string,
    @ApiQuery(empty) query: unknown, @ApiBody(empty) body: unknown) {
    parse(empty, query);
    parse(empty, body ?? {});
    return this.handlers.check(req.actor, projectId, parse(idSchema, id));
  }

  @Get(':mailHandlerId/log')
  @UnscopedParams('mailHandlerId')
  @ApiResponse(pageResultSchema(mailHandlerLogSchema))
  journal(@Req() req: ActorRequest, @Param('projectId') projectId: string, @handlerId id: string, @ApiQuery(pageSchema) query: unknown) {
    return this.handlers.journal(req.actor, projectId, parse(idSchema, id), parse(pageSchema, query));
  }
}
