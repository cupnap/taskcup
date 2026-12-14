import {Catch, Controller, Delete, Get, Inject, Patch, Post, Put, Req, UseFilters, type ArgumentsHost} from '@nestjs/common';
import {
  goalCreateSchema, goalFollowSchema, goalHistoryListSchema, goalHomeFeedSchema, goalHomeProjectsSchema, goalIdSchema, goalLinkedIssuesSchema, goalListSchema,
  goalOptionsSchema, goalPageSchema, goalPatchSchema, goalUpdateDeleteSchema, goalUpdateInputSchema, goalUpdateListSchema,
  goalUpdatePatchSchema, goalUpdateSettingsSchema, goalUpdateViewSchema,
  goalViewSchema, pageSchema, projectResultSchema, searchPageSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError, ApiFilter, Require, UnscopedParams, parse, resourceNotFound, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {Projects} from '../projects';
import {Goals} from './service';

const empty = z.object({}).strict();
const deleted = z.object({id: goalIdSchema}).strict();

@Catch(ApiError)
export class GoalScopeErrors extends ApiFilter {
  catch(error: ApiError, host: ArgumentsHost) {
    super.catch(error.getStatus() === 404 ? resourceNotFound() : error, host);
  }
}

@Controller('goals')
@Require('goals.home')
export class GoalHomeController {
  constructor(@Inject(Goals) private readonly goals: Goals) {}

  @Get('home')
  @ApiResponse(goalHomeFeedSchema)
  home(@Req() req: ActorRequest, @ApiQuery(pageSchema) query: unknown) {
    return this.goals.home(req.actor, parse(pageSchema, query));
  }

  @Get('options')
  @ApiResponse(goalOptionsSchema)
  options(@Req() req: ActorRequest, @ApiQuery(searchPageSchema) query: unknown) {
    return this.goals.options(req.actor, parse(searchPageSchema, query));
  }

  @Get('projects')
  @ApiResponse(goalHomeProjectsSchema)
  projects(@Req() req: ActorRequest, @ApiQuery(searchPageSchema) query: unknown) {
    return this.goals.projects(req.actor, parse(searchPageSchema, query));
  }

  @Get('update-settings')
  @ApiResponse(goalUpdateSettingsSchema)
  updateSettings(@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.goals.updateSettings();
  }
}

@Controller('projects/:projectId/goals')
@Require('goals.view', 'projectId')
@UseFilters(GoalScopeErrors)
export class ProjectGoalsController {
  constructor(
    @Inject(Goals) private readonly goals: Goals,
    @Inject(Projects) private readonly projects: Projects,
  ) {}

  @Get()
  @ApiResponse(goalListSchema)
  async list(@Req() req: ActorRequest, @ApiQuery(goalPageSchema) query: unknown) {
    return this.goals.list(await this.goals.visibleProject(req.actor, req.scope!.projectId!), parse(goalPageSchema, query));
  }

  @Post()
  @Require('goals.manage', 'projectId')
  @ApiResponse(goalViewSchema)
  create(@Req() req: ActorRequest, @ApiBody(goalCreateSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.goals.create(req.actor, req.scope!.projectId!, parse(goalCreateSchema, body));
  }

  @Get('context')
  @ApiResponse(projectResultSchema)
  async context(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    const projectId = await this.goals.visibleProject(req.actor, req.scope!.projectId!);
    return this.projects.detail(req.actor, projectId, undefined, 'goals.view');
  }

  @Get(':goalId')
  @UnscopedParams('goalId')
  @ApiResponse(goalViewSchema)
  async get(@Req() req: ActorRequest, @ApiParam('goalId', goalIdSchema) goalId: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.goals.get(await this.goals.visibleProject(req.actor, req.scope!.projectId!), parse(goalIdSchema, goalId));
  }

  @Patch(':goalId')
  @UnscopedParams('goalId')
  @Require('goals.edit', 'projectId')
  @ApiResponse(goalViewSchema)
  update(@Req() req: ActorRequest, @ApiParam('goalId', goalIdSchema) goalId: unknown,
    @ApiBody(goalPatchSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.goals.update(req.actor, req.scope!.projectId!, parse(goalIdSchema, goalId), parse(goalPatchSchema, body));
  }

  @Get(':goalId/issues')
  @UnscopedParams('goalId')
  @ApiResponse(goalLinkedIssuesSchema)
  async linkedIssues(@Req() req: ActorRequest, @ApiParam('goalId', goalIdSchema) goalId: unknown, @ApiQuery(pageSchema) query: unknown) {
    return this.goals.linkedIssues(req.actor, await this.goals.visibleProject(req.actor, req.scope!.projectId!), parse(goalIdSchema, goalId), parse(pageSchema, query));
  }

  @Get(':goalId/history')
  @UnscopedParams('goalId')
  @ApiResponse(goalHistoryListSchema)
  async history(@Req() req: ActorRequest, @ApiParam('goalId', goalIdSchema) goalId: unknown, @ApiQuery(pageSchema) query: unknown) {
    const id = parse(goalIdSchema, goalId);
    return this.goals.history(await this.goals.visibleProject(req.actor, req.scope!.projectId!), id, parse(pageSchema, query));
  }

  @Get(':goalId/updates')
  @UnscopedParams('goalId')
  @ApiResponse(goalUpdateListSchema)
  async updates(@Req() req: ActorRequest, @ApiParam('goalId', goalIdSchema) goalId: unknown, @ApiQuery(pageSchema) query: unknown) {
    return this.goals.updates(await this.goals.visibleProject(req.actor, req.scope!.projectId!), parse(goalIdSchema, goalId), parse(pageSchema, query));
  }

  @Post(':goalId/updates')
  @UnscopedParams('goalId')
  @Require('goals.publish', 'projectId')
  @ApiResponse(goalUpdateViewSchema)
  publish(@Req() req: ActorRequest, @ApiParam('goalId', goalIdSchema) goalId: unknown,
    @ApiBody(goalUpdateInputSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.goals.publish(req.actor, req.scope!.projectId!, parse(goalIdSchema, goalId), parse(goalUpdateInputSchema, body));
  }

  @Get(':goalId/updates/:updateId')
  @UnscopedParams('goalId','updateId')
  @ApiResponse(goalUpdateViewSchema)
  async readUpdate(@Req() req: ActorRequest,@ApiParam('goalId',goalIdSchema) goalId: unknown,
    @ApiParam('updateId',goalIdSchema) updateId: unknown,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    const id = parse(goalIdSchema,updateId);
    const goal = parse(goalIdSchema,goalId);
    return this.goals.readUpdate(await this.goals.visibleProject(req.actor,req.scope!.projectId!),goal,id);
  }

  @Patch(':goalId/updates/:updateId')
  @UnscopedParams('goalId', 'updateId')
  @Require('goals.publish', 'projectId')
  @ApiResponse(goalUpdateViewSchema)
  editUpdate(@Req() req: ActorRequest, @ApiParam('goalId', goalIdSchema) goalId: unknown,
    @ApiParam('updateId', goalIdSchema) updateId: unknown, @ApiBody(goalUpdatePatchSchema) body: unknown,
    @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.goals.editUpdate(req.actor, req.scope!.projectId!, parse(goalIdSchema, goalId),
      parse(goalIdSchema, updateId), parse(goalUpdatePatchSchema, body));
  }

  @Delete(':goalId/updates/:updateId')
  @UnscopedParams('goalId', 'updateId')
  @Require('goals.publish', 'projectId')
  @ApiResponse(deleted)
  deleteUpdate(@Req() req: ActorRequest, @ApiParam('goalId', goalIdSchema) goalId: unknown,
    @ApiParam('updateId', goalIdSchema) updateId: unknown, @ApiBody(goalUpdateDeleteSchema) body: unknown,
    @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.goals.deleteUpdate(req.actor, req.scope!.projectId!, parse(goalIdSchema, goalId),
      parse(goalIdSchema, updateId), parse(goalUpdateDeleteSchema, body).version);
  }

  @Get(':goalId/follow')
  @UnscopedParams('goalId')
  @ApiResponse(goalFollowSchema)
  async following(@Req() req: ActorRequest, @ApiParam('goalId', goalIdSchema) goalId: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.goals.following(req.actor, await this.goals.visibleProject(req.actor, req.scope!.projectId!), parse(goalIdSchema, goalId));
  }

  @Put(':goalId/follow')
  @UnscopedParams('goalId')
  @Require('goals.follow', 'projectId')
  @ApiResponse(goalFollowSchema)
  follow(@Req() req: ActorRequest, @ApiParam('goalId', goalIdSchema) goalId: unknown,
    @ApiBody(goalFollowSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.goals.follow(req.actor, req.scope!.projectId!, parse(goalIdSchema, goalId), parse(goalFollowSchema, body).following);
  }
}

@Controller('projects/:projectId/status-updates')
@Require('goals.view', 'projectId')
@UseFilters(GoalScopeErrors)
export class ProjectStatusUpdatesController {
  constructor(@Inject(Goals) private readonly goals: Goals) {}

  @Get()
  @ApiResponse(goalUpdateListSchema)
  async updates(@Req() req: ActorRequest, @ApiQuery(pageSchema) query: unknown) {
    return this.goals.updates(await this.goals.visibleProject(req.actor, req.scope!.projectId!), null, parse(pageSchema, query));
  }

  @Post()
  @Require('goals.publish', 'projectId')
  @ApiResponse(goalUpdateViewSchema)
  publish(@Req() req: ActorRequest, @ApiBody(goalUpdateInputSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.goals.publish(req.actor, req.scope!.projectId!, null, parse(goalUpdateInputSchema, body));
  }

  @Patch(':updateId')
  @UnscopedParams('updateId')
  @Require('goals.publish', 'projectId')
  @ApiResponse(goalUpdateViewSchema)
  editUpdate(@Req() req: ActorRequest, @ApiParam('updateId', goalIdSchema) updateId: unknown,
    @ApiBody(goalUpdatePatchSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.goals.editUpdate(req.actor, req.scope!.projectId!, null, parse(goalIdSchema, updateId), parse(goalUpdatePatchSchema, body));
  }

  @Delete(':updateId')
  @UnscopedParams('updateId')
  @Require('goals.publish', 'projectId')
  @ApiResponse(deleted)
  deleteUpdate(@Req() req: ActorRequest, @ApiParam('updateId', goalIdSchema) updateId: unknown,
    @ApiBody(goalUpdateDeleteSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.goals.deleteUpdate(req.actor, req.scope!.projectId!, null, parse(goalIdSchema, updateId), parse(goalUpdateDeleteSchema, body).version);
  }

  @Get('follow')
  @ApiResponse(goalFollowSchema)
  async following(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.goals.following(req.actor, await this.goals.visibleProject(req.actor, req.scope!.projectId!), null);
  }

  @Get(':updateId')
  @UnscopedParams('updateId')
  @ApiResponse(goalUpdateViewSchema)
  async readUpdate(@Req() req: ActorRequest,@ApiParam('updateId',goalIdSchema) updateId: unknown,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    const id = parse(goalIdSchema,updateId);
    return this.goals.readUpdate(await this.goals.visibleProject(req.actor,req.scope!.projectId!),null,id);
  }

  @Put('follow')
  @Require('goals.follow', 'projectId')
  @ApiResponse(goalFollowSchema)
  follow(@Req() req: ActorRequest, @ApiBody(goalFollowSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.goals.follow(req.actor, req.scope!.projectId!, null, parse(goalFollowSchema, body).following);
  }
}
