import {Controller, Delete, Get, HttpCode, Inject, Module, Patch, Post, Put, Req} from '@nestjs/common';
import {
  createWorklogSchema, deleteWorklogSchema, idSchema, issueKeySchema, pageResultSchema, pageSchema,
  updateWorklogSchema, worklogSchema, worklogSettingsSchema, worklogVisibilityChoiceSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {Database, parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {featureModule as IssuesModule, IssueScopeErrors} from '../issues';
import {Worklogs} from './entries';
import {RestWorklogDirectoryController,RestWorklogsController} from './rest-routes';
import {RestWorklogSync} from './rest-sync';
import './activity';
import './backfill';
import './query';
import {registerWorklogIssueExtensions} from './estimates';
import {WorklogTimesheetController} from './timesheet';
import './reports';
import {changeWorklogSettings, readWorklogSettings} from './settings';

registerWorklogIssueExtensions();

const empty = z.object({}).strict();
const worklogPage = pageResultSchema(worklogSchema);

@Controller('issues/:issueKey/worklogs')
@Require('issue.view', 'issueKey')
@IssueScopeErrors()
class WorklogController {
  constructor(@Inject(Worklogs) private readonly worklogs: Worklogs) {}

  @Get()
  @ApiResponse(worklogPage)
  list(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) key: string, @ApiQuery(pageSchema) page: unknown) {
    return this.worklogs.list(req.actor, {key}, parse(pageSchema, page));
  }

  @Get('visibility-options')
  @ApiResponse(z.array(worklogVisibilityChoiceSchema))
  options(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) key: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.worklogs.visibilityChoices(req.actor, {key});
  }

  @Get(':worklogId')
  @UnscopedParams('worklogId')
  @ApiResponse(worklogSchema)
  detail(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) key: string, @ApiParam('worklogId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.worklogs.detail(req.actor, {key}, parse(idSchema, id));
  }

  @Post()
  @Require('worklog.add', 'issueKey')
  @ApiResponse(worklogSchema)
  add(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) key: string, @ApiBody(createWorklogSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.worklogs.add(req.actor, {key}, parse(createWorklogSchema, body));
  }

  @Patch(':worklogId')
  @UnscopedParams('worklogId')
  @ApiResponse(worklogSchema)
  edit(
    @Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) key: string, @ApiParam('worklogId', idSchema) id: string,
    @ApiBody(updateWorklogSchema) body: unknown, @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.worklogs.edit(req.actor, {key}, parse(idSchema, id), parse(updateWorklogSchema, body));
  }

  @Delete(':worklogId')
  @HttpCode(204)
  @UnscopedParams('worklogId')
  remove(
    @Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) key: string, @ApiParam('worklogId', idSchema) id: string,
    @ApiBody(deleteWorklogSchema) body: unknown, @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    return this.worklogs.remove(req.actor, {key}, parse(idSchema, id), parse(deleteWorklogSchema, body)?.adjustment);
  }
}

@Controller('worklog/settings')
class WorklogSettingsController {
  constructor(@Inject(Database) private readonly db: Database) {}

  @Get()
  @Require('worklog.settings.read')
  @ApiResponse(worklogSettingsSchema)
  read(@ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return readWorklogSettings(this.db.pool);
  }

  @Put()
  @Require('worklog.settings.manage')
  @ApiResponse(worklogSettingsSchema)
  update(@Req() req: ActorRequest, @ApiBody(worklogSettingsSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    const settings = parse(worklogSettingsSchema, body);
    return this.db.transaction(tx => changeWorklogSettings(tx, req.actor, settings));
  }
}

@Module({
  imports: [IssuesModule],
  controllers: [RestWorklogDirectoryController, RestWorklogSync,RestWorklogsController, WorklogController, WorklogSettingsController, WorklogTimesheetController],
  providers: [Worklogs],
  exports: [Worklogs],
})
export class featureModule {}

export {Worklogs};
export {readWorklogFields} from './estimates';
export {readWorklogSettings} from './settings';
export {readableWorklog} from './visibility';
export {worklogEntryProject, worklogEntryProjectJoin} from './read-model';
