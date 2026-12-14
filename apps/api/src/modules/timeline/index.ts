import {Controller, Get, Inject, Module, Put, Req} from '@nestjs/common';
import {idSchema, timelineQuerySchema, timelineSettingsSchema, timelineSnapshotSchema} from '@taskcup/shared';
import {z} from 'zod';
import {parse, Require, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {featureModule as BoardsModule} from '../boards';
import {TimelineRead} from './read';
import {TimelineConfig} from './settings';
export {aggregateHierarchy,type Rollup} from './hierarchy';

const emptyQuery = z.object({}).strict();

@Controller('projects/:projectId/timeline')
class TimelineController {
  constructor(@Inject(TimelineRead) private readonly timeline: TimelineRead,
    @Inject(TimelineConfig) private readonly config: TimelineConfig) {}

  @Get()
  @Require('issue.view', 'projectId')
  @ApiResponse(timelineSnapshotSchema)
  get(@Req() {actor}: ActorRequest, @ApiParam('projectId', idSchema) projectId: string,
    @ApiQuery(timelineQuerySchema) query: unknown) {
    return this.timeline.read(actor, parse(idSchema, projectId).toLowerCase(), parse(timelineQuerySchema, query));
  }

  @Get('settings')
  @Require('timeline.manage', 'projectId')
  @ApiResponse(timelineSettingsSchema)
  settings(@ApiParam('projectId', idSchema) projectId: string, @ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    return this.config.read(parse(idSchema, projectId).toLowerCase());
  }

  @Put('settings')
  @Require('timeline.manage', 'projectId')
  @ApiResponse(timelineSettingsSchema)
  @ApiAdditionalResponse(400,409)
  configure(@Req() {actor}: ActorRequest, @ApiParam('projectId', idSchema) projectId: string,
    @ApiBody(timelineSettingsSchema) input: unknown, @ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    return this.config.update(actor, parse(idSchema, projectId).toLowerCase(), parse(timelineSettingsSchema, input));
  }
}

@Module({imports:[BoardsModule], controllers: [TimelineController], providers: [TimelineRead, TimelineConfig]})
export class featureModule {}
