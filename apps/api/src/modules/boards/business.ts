import {Controller, Inject, Post, Req} from '@nestjs/common';
import {addBoardStatusSchema, boardDetailsSchema, boardIdSchema} from '@taskcup/shared';
import {z} from 'zod';
import {parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {WorkflowPublication} from '../workflow';
import {BoardConfig} from './config';

const emptyQuery = z.object({}).strict();

@Controller('boards/:boardId/statuses')
export class BusinessBoardController {
  constructor(
    @Inject(BoardConfig) private readonly config: BoardConfig,
    @Inject(WorkflowPublication) private readonly workflow: WorkflowPublication,
  ) {}

  @Post()
  @Require('board.configure')
  @UnscopedParams('boardId')
  @ApiResponse(boardDetailsSchema)
  create(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) boardId: string,
    @ApiBody(addBoardStatusSchema) body: unknown, @ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    const input = parse(addBoardStatusSchema, body);
    return this.config.addBusinessStatus(req.actor, parse(boardIdSchema, boardId), input,
      (tx, projectId) => this.workflow.appendLocalStatus(tx, req.actor, projectId, input.name, input.category));
  }
}
