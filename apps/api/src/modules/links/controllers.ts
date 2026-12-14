import {Catch, Controller, Delete, Get, Header, HttpCode, Inject, Post, Put, Req, UseFilters, type ArgumentsHost} from '@nestjs/common';
import {
  externalLinkCreateSchema, externalLinkListSchema, externalLinkPageSchema, externalLinkRemovalSchema,
  externalLinkSchema, externalLinkUpdateSchema, idSchema, issueKeySchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError, ApiFilter, parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {ExternalLinks} from './service';

const empty = z.object({}).strict();

@Catch(ApiError)
export class ExternalLinkErrors extends ApiFilter {
  override catch(error: ApiError, host: ArgumentsHost) {
    return super.catch(error.getStatus() === 404 ? new ApiError(404, 'NOT_FOUND', 'Resource not found') : error, host);
  }
}

@Controller('projects/:projectId/pages')
@Require('links.pages.view', 'projectId')
@UseFilters(ExternalLinkErrors)
export class ProjectPagesController {
  constructor(@Inject(ExternalLinks) private readonly links: ExternalLinks) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiResponse(externalLinkPageSchema)
  list(@Req() req: ActorRequest, @ApiQuery(externalLinkListSchema) query: unknown) {
    return this.links.list(req.actor, {projectId: req.scope!.projectId!}, parse(externalLinkListSchema, query));
  }

  @Get(':externalLinkId')
  @UnscopedParams('externalLinkId')
  @Header('Cache-Control', 'no-store')
  @ApiResponse(externalLinkSchema)
  detail(@Req() req: ActorRequest, @ApiParam('externalLinkId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.links.detail(req.actor, {projectId: req.scope!.projectId!}, parse(idSchema, id));
  }

  @Post()
  @Require('links.pages.manage', 'projectId')
  @ApiResponse(externalLinkSchema)
  create(@Req() req: ActorRequest, @ApiBody(externalLinkCreateSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.links.create(req.actor, {projectId: req.scope!.projectId!}, parse(externalLinkCreateSchema, body));
  }

  @Put(':externalLinkId')
  @Require('links.pages.manage', 'projectId')
  @UnscopedParams('externalLinkId')
  @ApiAdditionalResponse(409)
  @ApiResponse(externalLinkSchema)
  update(@Req() req: ActorRequest, @ApiParam('externalLinkId', idSchema) id: string,
    @ApiBody(externalLinkUpdateSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.links.update(req.actor, {projectId: req.scope!.projectId!}, parse(idSchema, id), parse(externalLinkUpdateSchema, body));
  }

  @Delete(':externalLinkId')
  @Require('links.pages.manage', 'projectId')
  @UnscopedParams('externalLinkId')
  @ApiAdditionalResponse(409)
  @HttpCode(204)
  async remove(@Req() req: ActorRequest, @ApiParam('externalLinkId', idSchema) id: string,
    @ApiQuery(externalLinkRemovalSchema) query: unknown) {
    await this.links.remove(req.actor, {projectId: req.scope!.projectId!}, parse(idSchema, id), parse(externalLinkRemovalSchema, query).version);
  }
}

@Controller('issues/:issueKey/external-links')
@Require('issue.view', 'issueKey')
@UseFilters(ExternalLinkErrors)
export class IssueExternalLinksController {
  constructor(@Inject(ExternalLinks) private readonly links: ExternalLinks) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiResponse(externalLinkPageSchema)
  list(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) issueKey: string,
    @ApiQuery(externalLinkListSchema) query: unknown) {
    return this.links.list(req.actor, {issueKey}, parse(externalLinkListSchema, query));
  }

  @Get(':externalLinkId')
  @UnscopedParams('externalLinkId')
  @Header('Cache-Control', 'no-store')
  @ApiResponse(externalLinkSchema)
  detail(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) issueKey: string,
    @ApiParam('externalLinkId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.links.detail(req.actor, {issueKey}, parse(idSchema, id));
  }

  @Post()
  @Require('links.issue.manage', 'issueKey')
  @ApiResponse(externalLinkSchema)
  create(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) issueKey: string,
    @ApiBody(externalLinkCreateSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.links.create(req.actor, {issueKey}, parse(externalLinkCreateSchema, body));
  }

  @Put(':externalLinkId')
  @Require('links.issue.manage', 'issueKey')
  @UnscopedParams('externalLinkId')
  @ApiAdditionalResponse(409)
  @ApiResponse(externalLinkSchema)
  update(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) issueKey: string,
    @ApiParam('externalLinkId', idSchema) id: string,
    @ApiBody(externalLinkUpdateSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.links.update(req.actor, {issueKey}, parse(idSchema, id), parse(externalLinkUpdateSchema, body));
  }

  @Delete(':externalLinkId')
  @Require('links.issue.manage', 'issueKey')
  @UnscopedParams('externalLinkId')
  @ApiAdditionalResponse(409)
  @HttpCode(204)
  async remove(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) issueKey: string,
    @ApiParam('externalLinkId', idSchema) id: string,
    @ApiQuery(externalLinkRemovalSchema) query: unknown) {
    await this.links.remove(req.actor, {issueKey}, parse(idSchema, id), parse(externalLinkRemovalSchema, query).version);
  }
}
