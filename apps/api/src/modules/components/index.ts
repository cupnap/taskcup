import {Controller, Delete, Get, HttpCode, Inject, Module, Patch, Post, Req} from '@nestjs/common';
import {
  componentCreateSchema, componentIdSchema, componentMergeSchema, componentOptionSchema, componentPageSchema,
  componentPatchSchema, componentProjectSettingsSchema, componentTransferSchema, componentViewSchema, pageResultSchema, projectResultSchema,
  searchPageSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {Require, UnscopedParams, parse, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {Projects, ProjectsModule} from '../projects';
import {Components} from './service';
import {ComponentTransferWorker} from './transfer';
import './issue-extension';
import './query';

const empty = z.object({}).strict();

@Controller('projects/:projectId/components')
@Require('components.view', 'projectId')
class ComponentsController {
  constructor(
    @Inject(Components) private readonly components: Components,
    @Inject(Projects) private readonly projects: Projects,
  ) {}

  @Get()
  @ApiResponse(pageResultSchema(componentViewSchema))
  list(@Req() req: ActorRequest, @ApiQuery(componentPageSchema) query: unknown) {
    return this.components.list(req.actor, req.scope!.projectId!, parse(componentPageSchema, query));
  }

  @Get('options')
  @ApiResponse(pageResultSchema(componentOptionSchema))
  options(@Req() req: ActorRequest, @ApiQuery(searchPageSchema) query: unknown) {
    return this.components.options(req.scope!.projectId!, parse(searchPageSchema, query));
  }

  @Post()
  @Require('components.manage', 'projectId')
  @ApiResponse(componentViewSchema)
  create(@Req() req: ActorRequest, @ApiBody(componentCreateSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.components.create(req.actor, req.scope!.projectId!, parse(componentCreateSchema, body));
  }

  @Get('context')
  @ApiResponse(projectResultSchema)
  context(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.projects.detail(req.actor, req.scope!.projectId!, undefined, 'components.view');
  }

  @Get('settings')
  @Require('components.manage', 'projectId')
  @ApiResponse(componentProjectSettingsSchema)
  settings(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.components.settings(req.scope!.projectId!);
  }

  @Patch('settings')
  @Require('components.manage', 'projectId')
  @ApiResponse(componentProjectSettingsSchema)
  updateSettings(@Req() req: ActorRequest, @ApiBody(componentProjectSettingsSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.components.updateSettings(req.actor, req.scope!.projectId!, parse(componentProjectSettingsSchema, body));
  }

  @Get('transfers/:transferId')
  @UnscopedParams('transferId')
  @Require('components.manage', 'projectId')
  @ApiResponse(componentTransferSchema)
  transfer(@Req() req: ActorRequest, @ApiParam('transferId', componentIdSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.components.transferStatus(req.scope!.projectId!, parse(componentIdSchema, id));
  }

  @Post('transfers/:transferId/retry')
  @HttpCode(202)
  @UnscopedParams('transferId')
  @Require('components.manage', 'projectId')
  @ApiResponse(componentTransferSchema)
  retryTransfer(@Req() req: ActorRequest, @ApiParam('transferId', componentIdSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.components.retryTransfer(req.actor, req.scope!.projectId!, parse(componentIdSchema, id));
  }

  @Get(':componentId')
  @UnscopedParams('componentId')
  @ApiResponse(componentViewSchema)
  get(@Req() req: ActorRequest, @ApiParam('componentId', componentIdSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.components.get(req.actor, req.scope!.projectId!, parse(componentIdSchema, id));
  }

  @Patch(':componentId')
  @UnscopedParams('componentId')
  @Require('components.manage', 'projectId')
  @ApiResponse(componentViewSchema)
  update(@Req() req: ActorRequest, @ApiParam('componentId', componentIdSchema) id: unknown,
    @ApiBody(componentPatchSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.components.update(req.actor, req.scope!.projectId!, parse(componentIdSchema, id), parse(componentPatchSchema, body));
  }

  @Delete(':componentId')
  @HttpCode(202)
  @UnscopedParams('componentId')
  @Require('components.manage', 'projectId')
  @ApiResponse(componentTransferSchema)
  remove(@Req() req: ActorRequest, @ApiParam('componentId', componentIdSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.components.remove(req.actor, req.scope!.projectId!, parse(componentIdSchema, id));
  }

  @Post(':componentId/merge')
  @HttpCode(202)
  @UnscopedParams('componentId')
  @Require('components.manage', 'projectId')
  @ApiResponse(componentTransferSchema)
  merge(@Req() req: ActorRequest, @ApiParam('componentId', componentIdSchema) id: unknown,
    @ApiBody(componentMergeSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    const {targetId} = parse(componentMergeSchema, body);
    return this.components.remove(req.actor, req.scope!.projectId!, parse(componentIdSchema, id), targetId);
  }
}

@Module({imports: [ProjectsModule], controllers: [ComponentsController], providers: [Components, ComponentTransferWorker], exports: [Components]})
export class featureModule {}
export {activeComponentOptions, currentComponentDefault, syncComponentAssignments, restoreIssueComponentsFrom} from './storage';
export {Components};
