import { ApiQuery } from '../../core/api-schema';
import {Controller, Get, Inject, Param, Req} from '@nestjs/common';
import {z} from 'zod';
import {Require, parse, type ActorRequest} from '../../core';
import {Projects} from '../projects';

const emptyQuery = z.object({}).strict();

@Controller('projects/:projectId/permissions/context')
@Require('permissions.manage', 'projectId')
export class ProjectPermissionContext {
  constructor(@Inject(Projects) private readonly projects: Projects) {}

  @Get()
  async current(@Req() request: ActorRequest, @Param('projectId') id: string, @ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    const project = await this.projects.detail(request.actor, id, undefined, 'permissions.manage');
    return {id: project.id, key: project.key, name: project.name, actions: project.actions};
  }
}
