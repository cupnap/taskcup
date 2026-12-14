import {Controller, Delete, Get, Inject, Patch, Post, Put, Req} from '@nestjs/common';
import {taskcupUnion,
  goalFollowSchema, goalIdSchema, goalOptionSchema, goalUpdateDeleteSchema, goalUpdateListSchema, goalUpdateViewSchema,
  homeProjectCreateSchema, homeProjectDirectorySchema, homeProjectPatchSchema, homeProjectUpdatePatchSchema,
  homeProjectUpdateSchema, homeProjectViewSchema, pageResultSchema, pageSchema, searchPageSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {HomeProjects} from './home-projects';

const empty = z.object({}).strict();
const deleted = z.object({id: goalIdSchema});
const patchResult = taskcupUnion([homeProjectViewSchema, deleted.extend({accessRemoved: z.literal(true)})]);

@Controller('goals/home-projects')
@Require('goals.home')
export class HomeProjectController {
  constructor(@Inject(HomeProjects) private readonly projects: HomeProjects) {}

  @Get()
  @ApiResponse(homeProjectDirectorySchema)
  list(@Req() req: ActorRequest, @ApiQuery(searchPageSchema) query: unknown) {
    return this.projects.list(req.actor,parse(searchPageSchema,query));
  }

  @Get('project-options')
  @ApiResponse(pageResultSchema(goalOptionSchema.extend({key:z.string()})))
  projectOptions(@Req() req: ActorRequest,@ApiQuery(searchPageSchema) query: unknown) {
    return this.projects.projectOptions(req.actor,parse(searchPageSchema,query));
  }

  @Post()
  @Require('goals.home.write')
  @ApiResponse(homeProjectViewSchema)
  create(@Req() req: ActorRequest, @ApiBody(homeProjectCreateSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.projects.create(req.actor,parse(homeProjectCreateSchema,body));
  }

  @Get(':homeProjectId')
  @UnscopedParams('homeProjectId')
  @ApiResponse(homeProjectViewSchema)
  get(@Req() req: ActorRequest,@ApiParam('homeProjectId',goalIdSchema) id: unknown,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.projects.get(req.actor,parse(goalIdSchema,id));
  }

  @Patch(':homeProjectId')
  @UnscopedParams('homeProjectId')
  @Require('goals.home.write')
  @ApiResponse(patchResult)
  patch(@Req() req: ActorRequest,@ApiParam('homeProjectId',goalIdSchema) id: unknown,
    @ApiBody(homeProjectPatchSchema) body: unknown,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.projects.patch(req.actor,parse(goalIdSchema,id),parse(homeProjectPatchSchema,body));
  }

  @Get(':homeProjectId/follow')
  @UnscopedParams('homeProjectId')
  @ApiResponse(goalFollowSchema)
  following(@Req() req: ActorRequest,@ApiParam('homeProjectId',goalIdSchema) id: unknown,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.projects.following(req.actor,parse(goalIdSchema,id));
  }

  @Put(':homeProjectId/follow')
  @UnscopedParams('homeProjectId')
  @Require('goals.home.follow')
  @ApiResponse(goalFollowSchema)
  follow(@Req() req: ActorRequest,@ApiParam('homeProjectId',goalIdSchema) id: unknown,
    @ApiBody(goalFollowSchema) body: unknown,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.projects.follow(req.actor,parse(goalIdSchema,id),parse(goalFollowSchema,body).following);
  }

  @Get(':homeProjectId/updates')
  @UnscopedParams('homeProjectId')
  @ApiResponse(goalUpdateListSchema)
  updates(@Req() req: ActorRequest,@ApiParam('homeProjectId',goalIdSchema) id: unknown,@ApiQuery(pageSchema) query: unknown) {
    return this.projects.updates(req.actor,parse(goalIdSchema,id),parse(pageSchema,query));
  }

  @Post(':homeProjectId/updates')
  @UnscopedParams('homeProjectId')
  @Require('goals.home.write')
  @ApiResponse(goalUpdateViewSchema)
  publish(@Req() req: ActorRequest,@ApiParam('homeProjectId',goalIdSchema) id: unknown,
    @ApiBody(homeProjectUpdateSchema) body: unknown,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.projects.changeUpdate(req.actor,parse(goalIdSchema,id),{kind:'publish',input:parse(homeProjectUpdateSchema,body)});
  }

  @Get(':homeProjectId/updates/:updateId')
  @UnscopedParams('homeProjectId','updateId')
  @ApiResponse(goalUpdateViewSchema)
  readUpdate(@Req() req: ActorRequest,@ApiParam('homeProjectId',goalIdSchema) id: unknown,
    @ApiParam('updateId',goalIdSchema) update: unknown,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.projects.readUpdate(req.actor,parse(goalIdSchema,id),parse(goalIdSchema,update));
  }

  @Patch(':homeProjectId/updates/:updateId')
  @UnscopedParams('homeProjectId','updateId')
  @Require('goals.home.write')
  @ApiResponse(goalUpdateViewSchema)
  edit(@Req() req: ActorRequest,@ApiParam('homeProjectId',goalIdSchema) id: unknown,@ApiParam('updateId',goalIdSchema) update: unknown,
    @ApiBody(homeProjectUpdatePatchSchema) body: unknown,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.projects.changeUpdate(req.actor,parse(goalIdSchema,id),
      {kind:'edit',updateId:parse(goalIdSchema,update),input:parse(homeProjectUpdatePatchSchema,body)});
  }

  @Delete(':homeProjectId/updates/:updateId')
  @UnscopedParams('homeProjectId','updateId')
  @Require('goals.home.write')
  @ApiResponse(deleted)
  delete(@Req() req: ActorRequest,@ApiParam('homeProjectId',goalIdSchema) id: unknown,@ApiParam('updateId',goalIdSchema) update: unknown,
    @ApiBody(goalUpdateDeleteSchema) body: unknown,@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.projects.changeUpdate(req.actor,parse(goalIdSchema,id),
      {kind:'delete',updateId:parse(goalIdSchema,update),version:parse(goalUpdateDeleteSchema,body).version});
  }
}
