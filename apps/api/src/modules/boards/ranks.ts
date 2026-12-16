import { Injectable } from '@nestjs/common';
import { ApiError, type Transaction } from '../../core';

type RankAnchors = {beforeId?: string; afterId?: string; beforeRank?: string; afterRank?: string};
type RankedIssue = {id: string; rank: string};

const limit = 1n << 96n;
const appendSpacing = 1n << 32n;
const asNumber = (rank: string) => BigInt('0x' + rank);
const asRank = (rank: bigint) => rank.toString(16).padStart(24, '0');
const missingIssue = () => new ApiError(404, 'NOT_FOUND', 'Issue or rank anchor not found');

export function spacedRanks(lower: bigint, upper: bigint, count: number) {
  // Only odd values are eligible. Default ranks derived from issue numbers are even.
  const first = (lower + 1n) / 2n;
  const slots = upper / 2n - first;
  if (slots < count) return null;
  const gaps = slots - BigInt(count);
  return Array.from({length: count}, (_, i) => {
    const offset = BigInt(i);
    const ordinal = first + offset + gaps * (offset + 1n) / BigInt(count + 1);
    return asRank(2n * ordinal + 1n);
  });
}

@Injectable()
export class BoardRanks {
  // The caller serializes project rank changes before resolving visible issues and anchors.
  async move(tx: Transaction, projectId: string, issueIds: string[], anchors: RankAnchors) {
    let {ids, lower, upper} = await this.bounds(tx, projectId, issueIds, anchors);
    let ranks = spacedRanks(lower, upper, ids.length);
    let priorRanks: RankedIssue[] = [];
    if (!ranks && !anchors.beforeRank && !anchors.afterRank) {
      priorRanks = await this.rebalance(tx, projectId, lower, issueIds.length);
      ({ids, lower, upper} = await this.bounds(tx, projectId, issueIds, anchors));
      ranks = spacedRanks(lower, upper, ids.length);
    }
    if (!ranks) throw new ApiError(409, 'RANK_RANGE_EXHAUSTED', 'Unable to allocate ranks here. Refresh and move the issues again.');
    await this.setOverrides(tx, projectId, ids, ranks);
    const moved = new Set(issueIds);
    return {ranks, priorRanks, rebalanced: priorRanks.map(r => r.id).filter(id => !moved.has(id))};
  }

  private async bounds(
    {client}: Transaction, projectId: string, issueIds: string[], {beforeId, afterId, beforeRank, afterRank}: RankAnchors,
  ) {
    const referenceIds = [beforeId, afterId].filter((id): id is string => id !== undefined);
    const {rows} = await client.query<RankedIssue>(
      `SELECT id,board_rank AS rank FROM issues
        WHERE project_id=$1 AND id=ANY($2::uuid[]) AND board_rank IS NOT NULL ORDER BY board_rank`,
      [projectId, [...issueIds, ...referenceIds]],
    );
    if (rows.length !== issueIds.length + referenceIds.length) throw missingIssue();
    const before = beforeRank ?? rows.find(({id}) => id === beforeId)?.rank;
    const after = afterRank ?? rows.find(({id}) => id === afterId)?.rank;
    if (before && after && after >= before)
      throw new ApiError(409, 'RANK_ANCHORS_CHANGED', 'Rank anchors moved. Refresh before trying again.');

    const ids = rows.filter(({id}) => id !== beforeId && id !== afterId).map(({id}) => id);
    const bound = before ?? after;
    const preceding = before !== undefined || after === undefined;
    const comparison = bound === undefined ? '' : `AND board_rank ${preceding ? '<' : '>'} $3`;
    const {rows: [neighbour]} = await client.query<{rank: string}>(
      `SELECT board_rank AS rank FROM issues
        WHERE project_id=$1 AND board_rank IS NOT NULL AND id<>ALL($2::uuid[])
          ${comparison}
        ORDER BY board_rank ${preceding ? 'DESC' : 'ASC'} LIMIT 1`,
      bound === undefined ? [projectId, ids] : [projectId, ids, bound],
    );
    // A foreign after-anchor is absent from the project's index. Its rank
    // still bounds this interval when it lies closer to the before-anchor.
    const precedingRank = neighbour?.rank;
    const lowerRank = before && precedingRank && (!after || precedingRank > after) ? precedingRank : after ?? precedingRank;
    const upperRank = before ?? (after ? neighbour?.rank : undefined);
    const lower = lowerRank ? asNumber(lowerRank) : 0n;
    // Appends need a local gap on the same scale as a new issue's default rank.
    const appendBound = lower + BigInt(ids.length + 1) * appendSpacing;
    return {ids, lower, upper: upperRank ? asNumber(upperRank) : appendBound < limit ? appendBound : limit};
  }

  private async rebalance(tx: Transaction, projectId: string, leftOfGap: bigint, movedCount: number) {
    const pivot = asRank(leftOfGap);
    for (let size = Math.max(32, movedCount + 2); ; size *= 2) {
      const {rows} = await tx.client.query<RankedIssue>(
        `(SELECT id,board_rank AS rank FROM issues WHERE project_id=$1 AND board_rank<=$2
           ORDER BY board_rank DESC LIMIT $3)
         UNION ALL
         (SELECT id,board_rank AS rank FROM issues WHERE project_id=$1 AND board_rank>$2
           ORDER BY board_rank ASC LIMIT $3)
         ORDER BY rank`,
        [projectId, pivot, size + 1],
      );
      const leftCount = rows.filter(({rank}) => rank <= pivot).length;
      const leftGuard = leftCount > size ? rows[0] : undefined;
      const rightGuard = rows.length - leftCount > size ? rows.at(-1) : undefined;
      const lower = leftGuard ? asNumber(leftGuard.rank) : 0n;
      const upper = rightGuard ? asNumber(rightGuard.rank) : limit;
      const inside = rows.slice(leftGuard ? 1 : 0, rightGuard ? -1 : undefined);
      // Reserve space for future insertions around the gap. Widen the window only when necessary.
      if (upper - lower < BigInt(inside.length + 1) * (1n << 32n) && (leftGuard || rightGuard)) continue;
      const ranks = spacedRanks(lower, upper, inside.length);
      if (!ranks) throw new ApiError(409, 'RANK_RANGE_EXHAUSTED', 'Unable to rebalance project ranks');
      const changed = inside.flatMap(({id, rank}, index) => rank === ranks[index] ? [] : [{id, rank: ranks[index]!}]);
      const ids = changed.map(({id}) => id);
      // Old and replacement ranks can overlap while PostgreSQL updates the indexes.
      await tx.client.query('SET CONSTRAINTS issues_board_rank_unique DEFERRED');
      await this.setOverrides(tx, projectId, ids, changed.map(({rank}) => rank));
      await tx.client.query('SET CONSTRAINTS issues_board_rank_unique IMMEDIATE');
      const changedIds=new Set(ids);
      return inside.filter(row=>changedIds.has(row.id));
    }
  }

  async setOverrides({client}: Transaction, projectId: string, ids: string[], ranks: (string|null)[]) {
    const {rowCount} = await client.query(
      `UPDATE issues i SET board_rank_override=r.rank
        FROM unnest($2::uuid[],$3::text[]) AS r(id,rank)
        WHERE i.project_id=$1 AND i.id=r.id AND i.board_rank IS NOT NULL`,
      [projectId, ids, ranks],
    );
    if (rowCount !== ids.length) throw missingIssue();
  }
}
