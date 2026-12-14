import {Controller, Delete, Get, HttpCode, Inject, Module, Patch, Post, Put, Req} from '@nestjs/common';
import {idSchema, issueHierarchySettingsSchema, teamCreateSchema, teamPageSchema, teamPatchSchema,
  teamPeoplePageSchema, teamProfileSchema, teamSearchSchema, updateIssueHierarchySchema} from '@taskcup/shared';
import {z} from 'zod';
import {Require, UnscopedParams, parse, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {HierarchySettings} from './hierarchy-settings';
import {HierarchyTransferWorker} from './hierarchy-transfer';
import {Teams} from './service';
import './query';
import './issue-extension';

const empty = z.object({}).strict();

@Controller('teams')
@Require('teams.view')
class TeamsController {
  constructor(@Inject(Teams) private readonly teams: Teams) {}

  @Get()
  @ApiResponse(teamPageSchema)
  list(@Req() req: ActorRequest, @ApiQuery(teamSearchSchema) query: unknown) {
    return this.teams.list(req.actor,parse(teamSearchSchema,query));
  }

  @Get('people')
  @ApiResponse(teamPeoplePageSchema)
  people(@Req() req: ActorRequest, @ApiQuery(teamSearchSchema) query: unknown) {
    return this.teams.people(req.actor,parse(teamSearchSchema,query));
  }

  @Post()
  @Require('teams.change')
  @ApiResponse(teamProfileSchema)
  create(@Req() req: ActorRequest, @ApiBody(teamCreateSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.teams.create(req.actor,parse(teamCreateSchema,body));
  }

  @Get(':teamId')
  @UnscopedParams('teamId')
  @ApiResponse(teamProfileSchema)
  profile(@Req() req: ActorRequest, @ApiParam('teamId',idSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.teams.profile(req.actor,parse(idSchema,id));
  }

  @Get(':teamId/members')
  @UnscopedParams('teamId')
  @ApiResponse(teamPeoplePageSchema)
  members(@Req() req: ActorRequest, @ApiParam('teamId',idSchema) id: unknown, @ApiQuery(teamSearchSchema) query: unknown) {
    return this.teams.members(req.actor,parse(idSchema,id),parse(teamSearchSchema,query));
  }

  @Patch(':teamId')
  @UnscopedParams('teamId')
  @Require('teams.change')
  @ApiResponse(teamProfileSchema)
  update(@Req() req: ActorRequest, @ApiParam('teamId',idSchema) id: unknown,
    @ApiBody(teamPatchSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.teams.update(req.actor,parse(idSchema,id),parse(teamPatchSchema,body));
  }

  @Delete(':teamId')
  @UnscopedParams('teamId')
  @Require('teams.change')
  @HttpCode(204)
  archive(@Req() req: ActorRequest, @ApiParam('teamId',idSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.teams.archive(req.actor,parse(idSchema,id));
  }

  @Put(':teamId/members/:personId')
  @UnscopedParams('teamId','personId')
  @Require('teams.change')
  @ApiResponse(teamProfileSchema)
  add(@Req() req: ActorRequest, @ApiParam('teamId',idSchema) id: unknown,
    @ApiParam('personId',idSchema) personId: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.teams.changeMember(req.actor,parse(idSchema,id),parse(idSchema,personId),true);
  }

  @Delete(':teamId/members/:personId')
  @ApiAdditionalResponse(409)
  @UnscopedParams('teamId','personId')
  @Require('teams.change')
  @ApiResponse(teamProfileSchema)
  remove(@Req() req: ActorRequest, @ApiParam('teamId',idSchema) id: unknown,
    @ApiParam('personId',idSchema) personId: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.teams.changeMember(req.actor,parse(idSchema,id),parse(idSchema,personId),false);
  }
}

@Controller('admin/issue-hierarchy')
@Require('teams.hierarchy.manage')
class HierarchySettingsController {
  constructor(@Inject(HierarchySettings) private readonly settings: HierarchySettings) {}

  @Get()
  @ApiResponse(issueHierarchySettingsSchema)
  get(@ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.settings.get();
  }

  @Patch()
  @ApiResponse(issueHierarchySettingsSchema)
  @ApiAdditionalResponse(404,409)
  change(@Req() req: ActorRequest, @ApiBody(updateIssueHierarchySchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.settings.change(req.actor,parse(updateIssueHierarchySchema,body));
  }

  @Post('transfers/:transferId/retry')
  @UnscopedParams('transferId')
  @HttpCode(200)
  @ApiResponse(issueHierarchySettingsSchema)
  retry(@ApiParam('transferId',idSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.settings.retry(parse(idSchema,id));
  }
}

@Module({controllers: [TeamsController,HierarchySettingsController], providers: [Teams,HierarchySettings,HierarchyTransferWorker], exports: [Teams]})
export class featureModule {}
export {Teams};
