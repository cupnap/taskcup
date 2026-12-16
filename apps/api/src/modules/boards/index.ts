import { ApiAdditionalResponse, ApiBody, ApiDocumentBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { Controller, Delete, Get, HttpCode, Inject, Module, Patch, Post, Req, UseFilters } from '@nestjs/common';
import {taskcupUnion,
  boardCandidateQuerySchema, boardCandidateSchema, boardDetailsSchema, boardSummarySchema, pageResultSchema, boardDeleteSchema, boardDirectorySchema, boardSystemSettingsSchema, createLocatedBoardSchema, boardCardsSchema, boardEpicAssignmentSchema, boardFiltersSchema, boardIdSchema, boardIssueSchema, boardLaneSchema, boardLanesQuerySchema, boardMoveSchema, boardOverviewSchema,
  boardInlineIssueSchema, boardVersionAssignmentSchema, createBoardSchema, createVersionSchema, hiddenIssueCreationSchema,
  pageSchema, updateBoardSchema, versionTransferSchema,
} from '@taskcup/shared';
import { z } from 'zod';
import { requireLiveMutationToken } from '../../core/token-admission';
import { Database, parse, Require, UnscopedParams, type ActorRequest } from '../../core';
import { featureModule as IssuesModule, issueResponseSchema } from '../issues';
import { featureModule as WorkflowModule } from '../workflow';
import { BusinessBoardController } from './business';
import { BoardCardPresentationController } from './card-presentation-controller';
import { featureModule as QueryModule, ClientSignal, QueryBusyFilter } from '../query';
import { BoardConfig } from './config';
import { BoardInlineIssues } from './inline-issues';
import { ListRankController } from './list-rank';
import { registerBoardIssueExtensions } from './issue-extension';
import { BoardMoves } from './move';
import { BoardRanks } from './ranks';
import { BoardRead } from './read';
import { BoardSprints, BoardSprintsController } from './sprints';
import { SprintDeletionWorker } from './sprint-deletion';
import { BoardCountRecovery } from './count-backfill';
import { BoardVersions } from './versions';
import { AgileBoardController } from './rest-board';
import { AgileBacklogController, AgileSprintController } from './rest-sprint';
import { AgileIssueController } from './rest-issue';
import { AgileEpicController } from './rest-epic';
import { RestBoardActions } from './rest-actions';
import './query';

registerBoardIssueExtensions();
const emptyQuery = z.object({}).strict();
const createdBoardIssue = taskcupUnion([hiddenIssueCreationSchema,
  issueResponseSchema.extend({outsideBoard: z.literal(true).optional()})]);

@Controller('projects/:boardProjectId/boards')
class ProjectBoardsController {
  constructor(@Inject(BoardConfig) private readonly config: BoardConfig) {}

  @Get()
  @Require('board.read')
  @UnscopedParams('boardProjectId')
  @ApiResponse(pageResultSchema(boardSummarySchema))
  list(@Req() req: ActorRequest, @ApiParam('boardProjectId', boardIdSchema) projectId: string, @ApiQuery(pageSchema) input: unknown) {
    return this.config.listProject(req.actor, parse(boardIdSchema, projectId), parse(pageSchema, input));
  }

  @Post()
  @Require('board.configure')
  @UnscopedParams('boardProjectId')
  @ApiResponse(boardDetailsSchema)
  create(@Req() req: ActorRequest, @ApiParam('boardProjectId', boardIdSchema) projectId: string,
    @ApiBody(createBoardSchema) input: unknown, @ApiQuery(emptyQuery) query: unknown,
  ) {
    parse(emptyQuery, query);
    return this.config.create(req.actor, parse(boardIdSchema, projectId), parse(createBoardSchema, input));
  }
}

@Controller('boards')
class BoardDirectoryController {
  constructor(@Inject(BoardConfig) private readonly config: BoardConfig) {}

  @Get()
  @Require('board.read')
  @ApiResponse(pageResultSchema(boardSummarySchema))
  list(@Req() req: ActorRequest, @ApiQuery(boardDirectorySchema) input: unknown) {
    const {location, ...page} = parse(boardDirectorySchema, input);
    return this.config.list(req.actor, page, undefined, location === 'personal');
  }

  @Post()
  @Require('board.configure')
  @ApiResponse(boardDetailsSchema)
  create(@Req() req: ActorRequest, @ApiBody(createLocatedBoardSchema) input: unknown, @ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    const {projectId, ...settings} = parse(createLocatedBoardSchema, input);
    return this.config.create(req.actor, projectId, settings);
  }
}

@Controller('admin/boards/settings')
@Require('board.configureSystem')
class BoardSystemSettingsController {
  constructor(@Inject(Database) private readonly db: Database) {}

  @Get()
  @ApiResponse(boardSystemSettingsSchema)
  async read(@ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    const {rows: [settings]} = await this.db.pool.query('SELECT parallel_sprints AS "parallelSprints" FROM board_settings');
    return settings;
  }

  @Patch()
  @ApiResponse(boardSystemSettingsSchema)
  update(@Req() req: ActorRequest, @ApiBody(boardSystemSettingsSchema) body: unknown, @ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    const {parallelSprints} = parse(boardSystemSettingsSchema, body);
    return this.db.transaction(async ({client}) => {
      await client.query('SELECT singleton FROM board_settings FOR UPDATE');
      await requireLiveMutationToken(client, req.actor);
      const {rows: [settings]} = await client.query(
        'UPDATE board_settings SET parallel_sprints=$1 RETURNING parallel_sprints AS "parallelSprints"', [parallelSprints],
      );
      return settings;
    });
  }
}

@Controller('boards/:boardId')
class BoardsController {
  constructor(
    @Inject(BoardConfig) private readonly config: BoardConfig,
    @Inject(BoardRead) private readonly read: BoardRead,
    @Inject(BoardMoves) private readonly moves: BoardMoves,
    @Inject(BoardVersions) private readonly versions: BoardVersions,
    @Inject(BoardInlineIssues) private readonly inlineIssues: BoardInlineIssues,
  ) {}

  @Get()
  @Require('board.read')
  @UnscopedParams('boardId')
  @ApiResponse(boardDetailsSchema)
  detail(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string, @ApiQuery(emptyQuery) input: unknown) {
    parse(emptyQuery, input);
    return this.config.publicDetail(req.actor, parse(boardIdSchema, boardId));
  }

  @Post('issues')
  @Require('board.order')
  @UnscopedParams('boardId')
  @UseFilters(QueryBusyFilter)
  @ApiResponse(createdBoardIssue)
  @ApiAdditionalResponse(400, 404, 409, 422)
  createIssue(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) id: string,
    @ApiDocumentBody(boardInlineIssueSchema) input: unknown, @ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    return this.inlineIssues.create(req.actor, parse(boardIdSchema, id), parse(boardInlineIssueSchema, input));
  }

  @Patch()
  @Require('board.configure')
  @UnscopedParams('boardId')
  @UseFilters(QueryBusyFilter)
  @ApiResponse(boardDetailsSchema)
  update(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string, @ApiBody(updateBoardSchema) input: unknown) {
    return this.config.update(req.actor, parse(boardIdSchema, boardId), parse(updateBoardSchema, input));
  }

  @Delete()
  @HttpCode(204)
  @Require('board.configure')
  @UnscopedParams('boardId')
  async delete(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) id: string, @ApiQuery(boardDeleteSchema) input: unknown) {
    await this.config.delete(req.actor, parse(boardIdSchema, id), parse(boardDeleteSchema, input).version);
  }

  @Get('administrator-candidates')
  @Require('board.read')
  @UnscopedParams('boardId')
  @ApiResponse(pageResultSchema(boardCandidateSchema))
  candidates(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) id: string, @ApiQuery(boardCandidateQuerySchema) input: unknown) {
    const {kind, q, ...page} = parse(boardCandidateQuerySchema, input);
    return this.config.candidates(req.actor, parse(boardIdSchema, id), kind, q, page);
  }

  @Get('cards')
  @Require('board.read')
  @UnscopedParams('boardId')
  @UseFilters(QueryBusyFilter)
  @ApiResponse(pageResultSchema(boardIssueSchema))
  async cards(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string, @ApiQuery(boardCardsSchema) input: unknown, @ClientSignal() signal: AbortSignal) {
    const query = parse(boardCardsSchema, input);
    return this.read.cards(req.actor, await this.config.detail(req.actor, parse(boardIdSchema, boardId)), query, signal);
  }

  @Get('lanes')
  @Require('board.read')
  @UnscopedParams('boardId')
  @UseFilters(QueryBusyFilter)
  @ApiResponse(pageResultSchema(boardLaneSchema))
  async lanes(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string,
    @ApiQuery(boardLanesQuerySchema) input: unknown, @ClientSignal() signal: AbortSignal,
  ) {
    const query = parse(boardLanesQuerySchema, input);
    return this.read.lanes(req.actor, await this.config.detail(req.actor, parse(boardIdSchema, boardId)), query, signal);
  }

  @Get('cards/:cardId')
  @Require('board.read')
  @UnscopedParams('boardId', 'cardId')
  @UseFilters(QueryBusyFilter)
  @ApiResponse(z.object({items: z.array(boardIssueSchema)}))
  async card(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string,
    @ApiParam('cardId', boardIdSchema) cardId: string, @ApiQuery(boardFiltersSchema) input: unknown, @ClientSignal() signal: AbortSignal) {
    const filters = parse(boardFiltersSchema, input);
    return this.read.changedCards(
      req.actor, await this.config.readable(req.actor, parse(boardIdSchema, boardId)), parse(boardIdSchema, cardId), filters, signal,
    );
  }

  @Get('overview')
  @Require('board.read')
  @UnscopedParams('boardId')
  @UseFilters(QueryBusyFilter)
  @ApiResponse(boardOverviewSchema)
  async overview(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string, @ApiQuery(boardFiltersSchema) input: unknown, @ClientSignal() signal: AbortSignal) {
    const filters = parse(boardFiltersSchema, input);
    return this.read.overview(req.actor, await this.config.detail(req.actor, parse(boardIdSchema, boardId)), filters, signal);
  }

  @Get('epics')
  @Require('board.read')
  @UnscopedParams('boardId')
  async epics(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string, @ApiQuery(pageSchema) input: unknown) {
    const page = parse(pageSchema, input);
    return this.read.epics(req.actor, await this.config.readable(req.actor, parse(boardIdSchema, boardId)), page);
  }

  @Post('move')
  @HttpCode(200)
  @Require('board.order')
  @UnscopedParams('boardId')
  move(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string, @ApiDocumentBody(boardMoveSchema) input: unknown) {
    return this.moves.move(req.actor, parse(boardIdSchema, boardId), parse(boardMoveSchema, input));
  }

  @Post('version')
  @HttpCode(204)
  @ApiAdditionalResponse(400, 404, 409, 422)
  @Require('board.order')
  @UnscopedParams('boardId')
  assignVersion(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string,
    @ApiBody(boardVersionAssignmentSchema) input: unknown, @ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    return this.versions.assign(req.actor, parse(boardIdSchema, boardId), parse(boardVersionAssignmentSchema, input));
  }

  @Post('release')
  @HttpCode(202)
  @Require('board.configure')
  @UnscopedParams('boardId')
  @ApiResponse(versionTransferSchema)
  release(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string,
    @ApiBody(createVersionSchema) input: unknown, @ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    return this.versions.release(req.actor, parse(boardIdSchema, boardId), parse(createVersionSchema, input));
  }

  @Post('epic')
  @HttpCode(200)
  @Require('board.order')
  @UnscopedParams('boardId')
  assignEpic(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string, @ApiBody(boardEpicAssignmentSchema) input: unknown) {
    return this.moves.assignEpic(req.actor, parse(boardIdSchema, boardId), parse(boardEpicAssignmentSchema, input));
  }
}

@Module({
  imports: [IssuesModule, QueryModule, WorkflowModule],
  controllers: [ProjectBoardsController, BoardDirectoryController, BoardSystemSettingsController, BoardsController, BoardSprintsController,
    BusinessBoardController, BoardCardPresentationController, ListRankController,
    AgileBoardController, AgileBacklogController, AgileSprintController, AgileIssueController, AgileEpicController],
  exports: [BoardConfig, BoardSprints, BoardMoves],
  providers: [BoardConfig, BoardRead, BoardMoves, BoardRanks, BoardInlineIssues, BoardSprints, BoardVersions, SprintDeletionWorker, RestBoardActions, BoardCountRecovery],
})
export class featureModule {}

export { BoardConfig } from './config';
export { BoardSprints } from './sprints';
export { BoardMoves } from './move';
export { canReadBoardEvent, eventBoardFilter } from './event-access';
export { retainedSprintMembership } from './sprint-scope';
export { registerBusinessCategoryGrouping } from './category-grouping';
export {boardEstimateSql} from './board-estimation';
export { sprintHistoryProject } from './history-backfill';
export {BoardRanks,spacedRanks} from './ranks';
export {restoreSprintMemberships,restoreStoryPoints} from './issue-extension';
