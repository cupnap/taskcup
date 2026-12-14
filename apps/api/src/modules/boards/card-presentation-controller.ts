import {Controller, Get, Inject, Put, Req} from '@nestjs/common';
import {
  boardCoverSchema, boardCoverUpdateSchema, boardIdSchema, boardIssueDetailSchema,
  type Actor, type BoardCover, type BoardIssueDetail,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {requireLiveMutationToken} from '../../core/token-admission';
import {attachmentContentVisible, IssueAttachments, IssueReader, rasterPreviewType, recordIssueChanges} from '../issues';
import {QueryService} from '../query';
import {BoardConfig, type BoardRecord} from './config';
import {readBoardCovers, readBoardFields, registerBoardCoverHistory} from './card-presentation';

const empty = z.object({}).strict();
const coverResult = z.object({cover: boardCoverSchema.nullable()});
const missingCard = () => new ApiError(404, 'NOT_FOUND', 'Issue not found');

registerBoardCoverHistory();

@Controller('boards/:boardId/cards/:cardId')
export class BoardCardPresentationController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(BoardConfig) private readonly config: BoardConfig,
    @Inject(IssueReader) private readonly issues: IssueReader,
    @Inject(IssueAttachments) private readonly attachments: IssueAttachments,
    @Inject(QueryService) private readonly queries: QueryService,
  ) {}

  private async boardIssue(actor: Actor, board: BoardRecord, id: string, client: PoolClient, lock = false) {
    const issue = await this.issues.find(actor, {id}, client, lock);
    if (issue.type.epic || issue.type.subtask && (!issue.parentId ||
      !await this.issues.canRead(actor, issue.parentId, issue.projectId, false, client))) throw missingCard();
    if (!board.filterId && board.projectId !== issue.projectId) throw missingCard();
    if (board.filterId) {
      const bindRows = await this.config.matchedRows(actor, board, client, [id]);
      const values: unknown[] = [];
      const sql = bindRows(value => '$' + values.push(value));
      if (!(await client.query(`SELECT 1 FROM (${sql}) matches LIMIT 1`, values)).rowCount) throw missingCard();
    }
    if (board.kind !== 'scrum' && !(await client.query(
      'SELECT FROM board_column_statuses WHERE board_id=$1 AND status_id=$2', [board.id, issue.statusId],
    )).rowCount) throw missingCard();
    return issue;
  }

  @Get('detail')
  @Require('board.read')
  @UnscopedParams('boardId', 'cardId')
  @ApiResponse(boardIssueDetailSchema)
  detail(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) inputBoardId: unknown,
    @ApiParam('cardId', boardIdSchema) inputCardId: unknown, @ApiQuery(empty) query: unknown,
  ): Promise<BoardIssueDetail> {
    parse(empty, query);
    const boardId = parse(boardIdSchema, inputBoardId), id = parse(boardIdSchema, inputCardId);
    const {actor} = req;
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const board = await this.config.readable(actor, boardId, client);
      await this.boardIssue(actor, board, id, client);
      const settings = board.presentation?.detail;
      const projection = await readBoardFields(this.access, this.queries, actor, client, [id], settings?.fields ?? []);
      const cover = board.kind === 'business' ? (await readBoardCovers(this.access, actor, client, [id])).get(id) : undefined;
      return {fields: projection.get(id) ?? [], tabs: settings?.tabs ?? ['description', 'attachments', 'activity'], ...(cover && {cover})};
    });
  }

  @Put('cover')
  @Require('board.order')
  @UnscopedParams('boardId', 'cardId')
  @ApiResponse(coverResult)
  cover(@Req() req: ActorRequest, @ApiParam('boardId', boardIdSchema) inputBoardId: unknown,
    @ApiParam('cardId', boardIdSchema) inputCardId: unknown, @ApiBody(boardCoverUpdateSchema) body: unknown,
    @ApiQuery(empty) query: unknown,
  ) {
    parse(empty, query);
    const boardId = parse(boardIdSchema, inputBoardId), id = parse(boardIdSchema, inputCardId);
    const {attachmentId} = parse(boardCoverUpdateSchema, body);
    const {actor} = req;
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client, 'shared');
      const board = await this.config.readable(actor, boardId, client, true);
      await this.access.lockProjectArchive(client, board.projectId);
      const issue = await this.boardIssue(actor, board, id, client, true);
      await this.access.requireProject(actor, 'issue.edit', issue.projectId, client, id);
      if (board.kind !== 'business')
        throw new ApiError(400, 'INVALID_INPUT', 'Card covers are available on business boards');
      await requireLiveMutationToken(client, actor, issue.projectId);

      // Attachment deletion uses the same issue lock. Validate metadata through the ordinary
      // attachment policy and only then link the attachment to the card.
      let cover: BoardCover | null = null;
      if (attachmentId) {
        const attachment = await this.attachments.metadata(actor, issue.key, attachmentId, client);
        if (!rasterPreviewType(attachment.contentType))
          throw new ApiError(400, 'INVALID_INPUT', 'Choose an image attachment');
        cover = {attachmentId: attachment.id, name: attachment.name};
      }
      const previous = (await readBoardCovers(this.access, actor, client, [id])).get(id);
      if (cover?.attachmentId === previous?.attachmentId) return {cover};
      const {rowCount} = cover ? await client.query(
        `INSERT INTO board_issue_covers(issue_id,attachment_id) VALUES($1,$2)
         ON CONFLICT(issue_id) DO UPDATE SET attachment_id=excluded.attachment_id`, [id, cover.attachmentId],
      ) : await client.query(
        `DELETE FROM board_issue_covers c USING issues i
         WHERE c.issue_id=$1 AND i.id=c.issue_id AND ${attachmentContentVisible('i.project_id')}`, [id],
      );
      if (rowCount) {
        await recordIssueChanges(tx, issue, actor.id, [{field: 'boardCover', before: previous?.name ?? null, after: cover?.name ?? null}]);
        tx.publish({type: 'issue.updated', payload: {projectId: issue.projectId, issueId: id, actorId: actor.id, fields: ['boardCover']}});
      }
      return {cover};
    });
  }
}
