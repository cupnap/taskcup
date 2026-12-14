import {Get, HttpCode, Inject, Post, Put, Req, UseFilters} from '@nestjs/common';
import {nameSchema, type Issue} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError, Database, parse, Require, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {AgileV1, emptyRestQuery, jiraPage, restIssueRef} from '../../core/rest-api';
import {IssueReader, IssueScopeErrors, Issues} from '../issues';
import {ClientSignal, QueryBusyFilter} from '../query';
import {BoardRead} from './read';
import {RestBoardActions} from './rest-actions';
import {
  agileEpic, agileEpicMove, agileEpicSchema, agileIssuePage, agileIssueQuery, pageIssues,publicAgileEpics, rankField,
  type AgileIssueInput,
} from './rest-schema';

const editEpic = z.object({
  name:nameSchema.optional(), summary:z.string().trim().min(1).max(255).regex(/^[^\0\p{Cs}]*$/u).optional(),
  color:z.object({key:z.string().max(40)}).strict().optional(), done:z.boolean().optional(),
}).strict().refine(input => Object.keys(input).length > 0);
const epicRank = z.object({
  rankBeforeEpic:restIssueRef.optional(),rankAfterEpic:restIssueRef.optional(),rankCustomFieldId:z.literal(rankField).optional(),
}).strict().refine(input => Boolean(input.rankBeforeEpic) !== Boolean(input.rankAfterEpic));

function epicPresentation(issue: Issue) {
  const parsed = z.object({
    epicName:z.string().optional(),epicColor:z.string().optional(),epicStatus:z.enum(['todo','in_progress','done']).optional(),
  }).parse(issue.extensions ?? {});
  return agileEpic({id:issue.id,key:issue.key,title:issue.title,total:0,done:0,...parsed});
}

@AgileV1('epic')
@IssueScopeErrors()
@UseFilters(QueryBusyFilter)
export class AgileEpicController {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(Issues) private readonly issues: Issues,
    @Inject(BoardRead) private readonly read: BoardRead,
    @Inject(RestBoardActions) private readonly actions: RestBoardActions,
  ) {}

  @Get('none/issue')
  @Require('board.read')
  @ApiResponse(agileIssuePage)
  withoutEpic(@Req() req: ActorRequest, @ApiQuery(agileIssueQuery) query: unknown, @ClientSignal() signal: AbortSignal) {
    return this.list(req,undefined,'none',parse(agileIssueQuery,query),signal);
  }

  @Post('none/issue')
  @HttpCode(204)
  @Require('board.order')
  async removeMembership(@Req() req: ActorRequest, @ApiBody(agileEpicMove) body: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    await this.actions.assignEpic(req.actor,parse(agileEpicMove,body),null);
  }

  @Get(':issueIdOrKey')
  @Require('issue.view','issueIdOrKey')
  @ApiResponse(agileEpicSchema)
  async detail(@Req() req: ActorRequest, @ApiParam('issueIdOrKey',restIssueRef) _ref: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return (await publicAgileEpics(this.db,[epicPresentation(await this.find(req))]))[0];
  }

  @Post(':issueIdOrKey')
  @HttpCode(200)
  @Require('issue.edit','issueIdOrKey')
  @ApiResponse(agileEpicSchema)
  async update(@Req() req: ActorRequest, @ApiParam('issueIdOrKey',restIssueRef) _ref: unknown,
    @ApiBody(editEpic) body: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    const {name,summary,color,done} = parse(editEpic,body);
    const issue = await this.find(req);
    const updated = await this.issues.update(req.actor,{id:issue.id},{
      ...(summary !== undefined && {title:summary}),
      extensions:{...(name !== undefined && {epicName:name}),...(color !== undefined && {epicColor:color.key}),
        ...(done !== undefined && {epicStatus:done ? 'done' : 'todo'})},
    });
    return (await publicAgileEpics(this.db,[epicPresentation(updated)]))[0];
  }

  @Get(':issueIdOrKey/issue')
  @Require('issue.view','issueIdOrKey')
  @ApiResponse(agileIssuePage)
  async children(@Req() req: ActorRequest, @ApiParam('issueIdOrKey',restIssueRef) _ref: unknown,
    @ApiQuery(agileIssueQuery) query: unknown, @ClientSignal() signal: AbortSignal) {
    const input = parse(agileIssueQuery,query);
    const issue = await this.find(req);
    return this.list(req,issue.projectId,issue.id,input,signal);
  }

  @Post(':issueIdOrKey/issue')
  @HttpCode(204)
  @Require('issue.edit','issueIdOrKey')
  async assign(@Req() req: ActorRequest, @ApiParam('issueIdOrKey',restIssueRef) _ref: unknown,
    @ApiBody(agileEpicMove) body: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    const input = parse(agileEpicMove,body);
    const issue = await this.find(req);
    await this.actions.assignEpic(req.actor,input,issue.id);
  }

  @Put(':issueIdOrKey/rank')
  @HttpCode(204)
  @Require('issue.edit','issueIdOrKey')
  async rank(@Req() req: ActorRequest, @ApiParam('issueIdOrKey',restIssueRef) _ref: unknown,
    @ApiBody(epicRank) body: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    const {rankBeforeEpic,rankAfterEpic} = parse(epicRank,body);
    const issue = await this.find(req);
    await this.actions.rank(req.actor,{rankBeforeIssue:rankBeforeEpic,rankAfterIssue:rankAfterEpic,issues:[issue.id]},true);
  }

  private async find(req: ActorRequest) {
    const issue = await this.reader.detail(req.actor,{id:req.scope!.issueId!});
    if (!issue.type.epic) throw new ApiError(404,'NOT_FOUND','Epic not found');
    return issue;
  }

  private async list(req:ActorRequest, projectId: string | undefined, epicId: string,
    input: AgileIssueInput, signal: AbortSignal) {
    const page = await jiraPage(this.db,req,input,page=>
      this.read.agileEpicCards(req.actor,projectId,page,epicId,input.jql,signal));
    return pageIssues(this.db,page,input.fields);
  }
}
