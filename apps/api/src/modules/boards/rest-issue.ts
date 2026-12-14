import {Get, HttpCode, Inject, Put, Req} from '@nestjs/common';
import {taskcupPipeline, taskcupUnion,storyPointsSchema} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {restEntityRef,restInternalId} from '../../core/rest-ids';
import {AgileV1, emptyRestQuery, restIssueRef} from '../../core/rest-api';
import {IssueScopeErrors, Issues} from '../issues';
import {BoardConfig} from './config';
import {BoardRead} from './read';
import {RestBoardActions} from './rest-actions';
import {agileCardSchema, agileRank,publicAgileCards} from './rest-schema';

const fields = z.object({fields:z.string().max(4096).regex(/^[^\0]*$/).optional()}).strict();
const estimationQuery = z.object({boardId:restEntityRef}).strict();
const estimationBody = z.object({value:taskcupUnion([storyPointsSchema,taskcupPipeline(z.string().regex(/^\d{1,9}(\.\d{1,8})?$/).transform(Number))])}).strict();
const estimationResult = z.object({fieldId:z.literal('storyPoints'),value:storyPointsSchema});

@AgileV1('issue')
@IssueScopeErrors()
export class AgileIssueController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(RestBoardActions) private readonly actions: RestBoardActions,
    @Inject(BoardRead) private readonly read: BoardRead,
    @Inject(BoardConfig) private readonly config: BoardConfig,
    @Inject(Issues) private readonly issues: Issues,
  ) {}

  @Put('rank')
  @HttpCode(204)
  @Require('board.order')
  async rank(@Req() req: ActorRequest, @ApiBody(agileRank) body: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    await this.actions.rank(req.actor,parse(agileRank,body));
  }

  @Get(':issueIdOrKey')
  @Require('issue.view','issueIdOrKey')
  @ApiResponse(agileCardSchema)
  async detail(@Req() req: ActorRequest, @ApiParam('issueIdOrKey',restIssueRef) _ref: unknown, @ApiQuery(fields) query: unknown) {
    const input = parse(fields,query);
    const {projectId,issueId} = req.scope!;
    const [issue] = await publicAgileCards(this.db,[await this.read.agileIssue(req.actor,projectId!,issueId!)],input.fields);
    if (!issue) throw new ApiError(404,'NOT_FOUND','Issue not found');
    return issue;
  }

  @Get(':issueIdOrKey/estimation')
  @Require('issue.view','issueIdOrKey')
  @ApiResponse(estimationResult)
  async estimation(@Req() req: ActorRequest, @ApiParam('issueIdOrKey',restIssueRef) _ref: unknown, @ApiQuery(estimationQuery) query: unknown) {
    const {boardId} = parse(estimationQuery,query);
    const {issueId} = req.scope!;
    return {fieldId:'storyPoints' as const,value:(await this.boardEstimate(req.actor,boardId,issueId!)).storyPoints};
  }

  @Put(':issueIdOrKey/estimation')
  @Require('issue.edit','issueIdOrKey')
  @ApiResponse(estimationResult)
  async estimate(@Req() req: ActorRequest, @ApiParam('issueIdOrKey',restIssueRef) _ref: unknown,
    @ApiBody(estimationBody) body: unknown, @ApiQuery(estimationQuery) query: unknown) {
    const {value} = parse(estimationBody,body);
    const {boardId} = parse(estimationQuery,query);
    const {projectId,issueId} = req.scope!;
    await this.boardEstimate(req.actor,boardId,issueId!);
    await this.access.requireProject(req.actor,'board.view',projectId!,undefined,issueId,'read');
    const issue = await this.issues.update(req.actor,{id:issueId!},{extensions:{storyPoints:value}});
    return {fieldId:'storyPoints' as const,value:parse(storyPointsSchema,issue.extensions?.storyPoints ?? null)};
  }

  private async boardEstimate(actor: ActorRequest['actor'], id: string, issueId: string) {
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const board = await this.config.readable(actor,await restInternalId(client,'boards',id),client);
      const [issue] = await this.read.select(actor,board,[issueId],client);
      if (!issue) {
        // Select through the board's filter and apply the normal issue-not-found response.
        throw new ApiError(404,'NOT_FOUND','Issue not found');
      }
      return issue;
    });
  }
}
