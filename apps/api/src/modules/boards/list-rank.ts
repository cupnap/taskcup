import {Controller, HttpCode, Inject, Post, Req} from '@nestjs/common';
import {idSchema, issueRankSchema} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, visibleIssues, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery} from '../../core/api-schema';
import {requireLiveMutationToken} from '../../core/token-admission';
import {recordIssueChanges} from '../issues';
import {BoardRanks} from './ranks';

const emptyQuery = z.object({}).strict();

@Controller('projects/:projectId/issue-rank')
export class ListRankController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(BoardRanks) private readonly ranks: BoardRanks,
  ) {}

  @Post()
  @HttpCode(204)
  @Require('board.rank', 'projectId')
  move(@Req() {actor}: ActorRequest, @ApiParam('projectId', idSchema) projectId: string,
    @ApiBody(issueRankSchema) body: unknown, @ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery, query);
    const {issueId, beforeId, afterId, expectedRank} = parse(issueRankSchema, body);
    const ids = [issueId, beforeId ?? afterId];
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client, 'shared');
      await this.access.requireProject(actor, 'board.rank', projectId, client, undefined, 'write');
      await client.query('SELECT project_id FROM issue_counters WHERE project_id=$1 FOR UPDATE', [projectId]);
      await client.query('SELECT id FROM issues WHERE project_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',
        [projectId, ids]);
      await requireLiveMutationToken(client, actor, projectId);
      const visible = visibleIssues(this.access, actor);
      const {rows} = await client.query<{id: string; rank: string}>(`SELECT id,board_rank AS rank FROM (${visible.sql}) i
        WHERE project_id=$${visible.values.length + 1} AND id=ANY($${visible.values.length + 2}::uuid[])`,
        [...visible.values, projectId, ids]);
      if (rows.length !== ids.length) throw new ApiError(404, 'NOT_FOUND', 'Issue or rank anchor not found');
      const originalRank = rows.find(row => row.id === issueId)!.rank;
      if (originalRank !== expectedRank)
        throw new ApiError(409, 'ISSUE_RANK_STALE', 'The issue rank changed. Refresh the list before moving it again.');
      const {ranks: [rank], rebalanced} = await this.ranks.move(tx, projectId, [issueId], {beforeId, afterId});
      for (const id of rebalanced) tx.publish({type: 'board.rank.rebalanced', payload: {projectId, issueId: id}});
      await recordIssueChanges(tx, {id: issueId, projectId}, actor.id, [
        {field: 'rank', before: originalRank, after: rank},
      ]);
      tx.publish({type: 'issue.updated', payload: {projectId, issueId, actorId: actor.id, fields: ['rank']}});
    });
  }
}
