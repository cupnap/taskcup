import {Delete, Get, HttpCode, Inject, Post, Put, Req, UseFilters} from '@nestjs/common';
import {createSprintSchema, type Sprint} from '@taskcup/shared';
import {ApiError, Database, parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {restEntityRef,restInternalId} from '../../core/rest-ids';
import {AgileV1, emptyRestQuery, jiraPage} from '../../core/rest-api';
import {ClientSignal, QueryBusyFilter} from '../query';
import {BoardConfig} from './config';
import {BoardRead} from './read';
import {RestBoardActions} from './rest-actions';
import {
  agileIssueMove, agileIssuePage, agileIssueQuery, agileSprint, agileSprintSchema,
  nativeSprintStatus, pageIssues,publicAgileSprints, sprintCreate, sprintUpdate,
} from './rest-schema';
import {BoardSprints} from './sprints';

@AgileV1('sprint')
@UseFilters(QueryBusyFilter)
export class AgileSprintController {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(BoardSprints) private readonly sprints: BoardSprints,
    @Inject(BoardConfig) private readonly config: BoardConfig,
    @Inject(BoardRead) private readonly read: BoardRead,
    @Inject(RestBoardActions) private readonly actions: RestBoardActions,
  ) {}

  @Post()
  @Require('board.order')
  @ApiResponse(agileSprintSchema)
  async create(@Req() req: ActorRequest, @ApiBody(sprintCreate) body: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    const {originBoardId,...fields} = parse(sprintCreate,body);
    return this.present(await this.sprints.create(req.actor,await restInternalId(this.db.pool,'boards',originBoardId),parse(createSprintSchema,fields)));
  }

  @Get(':sprintId')
  @Require('board.read')
  @UnscopedParams('sprintId')
  @ApiResponse(agileSprintSchema)
  async detail(@Req() req: ActorRequest, @ApiParam('sprintId',restEntityRef) ref: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return this.present(await this.sprints.restDetail(req.actor,await restInternalId(this.db.pool,'board_sprints',ref)));
  }

  @Put(':sprintId')
  @Require('board.order')
  @UnscopedParams('sprintId')
  @ApiResponse(agileSprintSchema)
  async put(@Req() req: ActorRequest, @ApiParam('sprintId',restEntityRef) ref: unknown,
    @ApiBody(sprintUpdate) body: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return this.update(req.actor,await restInternalId(this.db.pool,'board_sprints',ref),body,true);
  }

  @Post(':sprintId')
  @HttpCode(200)
  @Require('board.order')
  @UnscopedParams('sprintId')
  @ApiResponse(agileSprintSchema)
  async patch(@Req() req: ActorRequest, @ApiParam('sprintId',restEntityRef) ref: unknown,
    @ApiBody(sprintUpdate) body: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return this.update(req.actor,await restInternalId(this.db.pool,'board_sprints',ref),body,false);
  }

  private async present(sprint:Sprint) {
    const [result] = await publicAgileSprints(this.db,[agileSprint(sprint)]);
    if (!result) throw new ApiError(404,'NOT_FOUND','Sprint not found');
    return result;
  }

  private async update(actor: ActorRequest['actor'], id: string, body: unknown, replace: boolean) {
    const {state,...input} = parse(sprintUpdate,body);
    const current = await this.sprints.restDetail(actor,id);
    const status = state ? nativeSprintStatus(state) : current.status;
    const fields = replace ? {...input,goal:input.goal ?? '',startDate:input.startDate ?? null,endDate:input.endDate ?? null} : input;
    let updated: Sprint;
    if (status === current.status) {
      updated = await this.sprints.update(actor,current.boardId,id,fields,current.status);
    } else if (status === 'active') {
      updated = await this.sprints.start(actor,current.boardId,id,fields,true);
    } else if (status === 'completed') {
      updated = await this.sprints.complete(actor,current.boardId,id,null,fields);
    } else {
      throw new ApiError(409, 'SPRINT_STATE_CHANGED', 'An active or closed sprint cannot be returned to the backlog');
    }
    return this.present(updated);
  }

  @Delete(':sprintId')
  @HttpCode(204)
  @Require('board.order')
  @UnscopedParams('sprintId')
  async remove(@Req() req: ActorRequest, @ApiParam('sprintId',restEntityRef) ref: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    const sprint = await this.sprints.restDetail(req.actor,await restInternalId(this.db.pool,'board_sprints',ref));
    await this.sprints.delete(req.actor,sprint.boardId,sprint.id);
  }

  @Get(':sprintId/issue')
  @Require('board.read')
  @UnscopedParams('sprintId')
  @ApiResponse(agileIssuePage)
  async issues(@Req() req: ActorRequest, @ApiParam('sprintId',restEntityRef) ref: unknown,
    @ApiQuery(agileIssueQuery) query: unknown, @ClientSignal() signal: AbortSignal) {
    const input = parse(agileIssueQuery,query);
    const sprint = await this.sprints.restDetail(req.actor,await restInternalId(this.db.pool,'board_sprints',ref));
    const board = await this.config.detail(req.actor,sprint.boardId);
    const page = await jiraPage(this.db,req,input,page=>
      this.read.agileCards(req.actor,board,page,{sprintId:sprint.id,jql:input.jql},signal));
    return pageIssues(this.db,page,input.fields);
  }

  @Post(':sprintId/issue')
  @HttpCode(204)
  @Require('board.order')
  @UnscopedParams('sprintId')
  async move(@Req() req: ActorRequest, @ApiParam('sprintId',restEntityRef) ref: unknown,
    @ApiBody(agileIssueMove) body: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    const input = parse(agileIssueMove,body);
    const sprint = await this.sprints.restDetail(req.actor,await restInternalId(this.db.pool,'board_sprints',ref));
    return this.actions.move(req.actor,sprint.boardId,input,{sprintId:sprint.id});
  }
}

@AgileV1('backlog')
export class AgileBacklogController {
  constructor(@Inject(RestBoardActions) private readonly actions:RestBoardActions,@Inject(Database) private readonly db:Database) {}

  @Post('issue')
  @HttpCode(204)
  @Require('board.order')
  async backlog(@Req() req: ActorRequest, @ApiBody(agileIssueMove) body: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    await this.actions.backlog(req.actor,parse(agileIssueMove,body));
  }

  @Post(':boardId/issue')
  @HttpCode(204)
  @Require('board.order')
  @UnscopedParams('boardId')
  async boardBacklog(@Req() req: ActorRequest, @ApiParam('boardId',restEntityRef) id: unknown,
    @ApiBody(agileIssueMove) body: unknown, @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    await this.actions.backlog(req.actor,parse(agileIssueMove,body),await restInternalId(this.db.pool,'boards',id));
  }
}
