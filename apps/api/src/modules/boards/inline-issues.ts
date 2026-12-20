import {Inject, Injectable} from '@nestjs/common';
import type {Actor, BoardInlineIssue, BoardInlineIssueResult} from '@taskcup/shared';
import {AccessService, ApiError, Database} from '../../core';
import {lockIssueConfiguration} from '../../core/issue-configuration';
import {requireLiveMutationToken} from '../../core/token-admission';
import {IssueReader, Issues, IssueTransitionPolicy} from '../issues';
import {BoardConfig, columnMissing, requireBoardVersion} from './config';
import {BoardSprints} from './sprints';

@Injectable()
export class BoardInlineIssues {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(BoardConfig) private readonly config: BoardConfig,
    @Inject(BoardSprints) private readonly sprints: BoardSprints,
    @Inject(Issues) private readonly issues: Issues,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(IssueTransitionPolicy) private readonly transitions: IssueTransitionPolicy,
  ) {}

  create(actor: Actor, boardId: string, {columnId, sprintId, version, ...issue}: BoardInlineIssue): Promise<BoardInlineIssueResult> {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await lockIssueConfiguration(client);
      const board = await this.config.readable(actor, boardId, client, true);
      requireBoardVersion(board, version);
      if (board.kind === 'scrum' && columnId && !sprintId)
        throw new ApiError(400, 'BOARD_WRONG_VIEW', 'A Scrum board column requires an active sprint');
      const {projectId} = board;
      await this.access.requireProject(actor, 'issue.create', projectId, client, undefined, 'write');
      await requireLiveMutationToken(client, actor, projectId);
      const details = columnId ? await this.config.detail(actor, board.id, client) : undefined;
      const column = details?.columns.find(column => column.id === columnId);
      if (columnId && !column?.statusIds.length) throw columnMissing();
      const finish = column || sprintId ? async (issueId: string) => {
        const current = await this.reader.find(actor, {id: issueId}, client);
        if (column && !column.statusIds.includes(current.statusId)) {
          const candidates = details!.statuses.filter(({id}) => column.statusIds.includes(id));
          const allowed = await this.transitions.availableStatuses(current, candidates, actor, client);
          const target = allowed.find(status => !('screen' in status && status.screen));
          if (!target) throw await this.transitions.closedRefusal(current, column.statusIds, actor, client)
            ?? new ApiError(409, 'ISSUE_TRANSITION_UNAVAILABLE', 'No direct transition to the requested board column');
          await this.issues.update(actor, {id: issueId}, {statusId: target.id});
        }
        if (sprintId) {
          await this.access.requireProject(actor, 'board.rank', projectId, client, issueId, 'write');
          if (current.type.subtask)
            throw new ApiError(400, 'SUBTASK_SPRINT_INHERITED', 'The parent issue determines the subtask sprint');
          await this.sprints.lockForMove(tx, [sprintId], [issueId]);
          await this.sprints.requireInlineDestination(tx, actor, board, sprintId, !!column);
          await this.sprints.assign(tx, board, actor, [issueId], sprintId);
        }
      } : undefined;
      const {id, result} = await this.issues.createInTransaction(tx, actor, projectId, issue, finish);
      if (board.filterId && !('hiddenBySecurity' in result)) {
        const matched = await this.config.matchedRows(actor, board, client, [id]);
        const values: unknown[] = [];
        const sql = matched(value => '$' + values.push(value));
        if (!(await client.query(`SELECT 1 FROM (${sql}) matches`, values)).rowCount)
          return {...result, outsideBoard: true};
      }
      return result;
    });
  }
}
