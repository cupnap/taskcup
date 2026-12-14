import {Controller, Get, HttpCode, Inject, Patch, Post, Req} from '@nestjs/common';
import {
  categoryIdSchema, categoryInputSchema, categoryOptionSchema, categoryPatchSchema, categoryRetireSchema, categoryTransferSchema,
  categoryViewSchema, idSchema, pageResultSchema, projectResultSchema, searchPageSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {Require, UnscopedParams, parse, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {Projects} from '../projects';
import {CategoryCatalogue} from './service';

const empty = z.object({}).strict();
@Controller('projects/:projectId/categories')
@Require('categories.view', 'projectId')
export class CategoriesController {
  constructor(
    @Inject(CategoryCatalogue) private readonly categories: CategoryCatalogue,
    @Inject(Projects) private readonly projects: Projects,
  ) {}

  @Get()
  @ApiResponse(pageResultSchema(categoryViewSchema))
  list(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) _projectId: string, @ApiQuery(searchPageSchema) query: unknown) {
    return this.categories.list(req.actor, req.scope!.projectId!, parse(searchPageSchema, query));
  }

  @Get('options')
  @ApiResponse(pageResultSchema(categoryOptionSchema))
  options(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) _projectId: string, @ApiQuery(searchPageSchema) query: unknown) {
    return this.categories.options(req.scope!.projectId!, parse(searchPageSchema, query));
  }

  @Get('context')
  @ApiResponse(projectResultSchema)
  context(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) _projectId: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.projects.detail(req.actor, req.scope!.projectId!, undefined, 'categories.view');
  }

  @Post()
  @Require('categories.manage', 'projectId')
  @ApiAdditionalResponse(409)
  @ApiResponse(categoryViewSchema)
  create(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) _projectId: string,
    @ApiBody(categoryInputSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.categories.create(req.actor, req.scope!.projectId!, parse(categoryInputSchema, body));
  }

  @Get('transfers/current')
  @Require('categories.manage', 'projectId')
  @ApiResponse(z.object({transfer: categoryTransferSchema.nullable()}))
  async currentTransfer(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) _projectId: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return {transfer: await this.categories.activeTransfer(req.actor, req.scope!.projectId!)};
  }

  @Get('transfers/:transferId')
  @Require('categories.manage', 'projectId')
  @UnscopedParams('transferId')
  @ApiResponse(categoryTransferSchema)
  progress(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) _projectId: string,
    @ApiParam('transferId', categoryIdSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.categories.progress(req.actor, req.scope!.projectId!, parse(categoryIdSchema, id));
  }

  @Post('transfers/:transferId/retry')
  @HttpCode(202)
  @Require('categories.manage', 'projectId')
  @UnscopedParams('transferId')
  @ApiAdditionalResponse(409)
  @ApiResponse(categoryTransferSchema)
  retry(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) _projectId: string,
    @ApiParam('transferId', categoryIdSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.categories.retry(req.actor, req.scope!.projectId!, parse(categoryIdSchema, id));
  }

  @Get(':categoryId')
  @UnscopedParams('categoryId')
  @ApiResponse(categoryViewSchema)
  get(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) _projectId: string,
    @ApiParam('categoryId', categoryIdSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.categories.get(req.actor, req.scope!.projectId!, parse(categoryIdSchema, id));
  }

  @Patch(':categoryId')
  @Require('categories.manage', 'projectId')
  @UnscopedParams('categoryId')
  @ApiAdditionalResponse(409)
  @ApiResponse(categoryViewSchema)
  patch(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) _projectId: string,
    @ApiParam('categoryId', categoryIdSchema) id: unknown, @ApiBody(categoryPatchSchema) body: unknown,
    @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.categories.update(req.actor, req.scope!.projectId!, parse(categoryIdSchema, id), parse(categoryPatchSchema, body));
  }

  @Post(':categoryId/retire')
  @HttpCode(202)
  @Require('categories.manage', 'projectId')
  @UnscopedParams('categoryId')
  @ApiAdditionalResponse(409)
  @ApiResponse(categoryTransferSchema)
  retire(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) _projectId: string,
    @ApiParam('categoryId', categoryIdSchema) id: unknown, @ApiBody(categoryRetireSchema) body: unknown,
    @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.categories.retire(req.actor, req.scope!.projectId!, parse(categoryIdSchema, id), parse(categoryRetireSchema, body).version);
  }
}
