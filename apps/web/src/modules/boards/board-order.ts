import type { BoardIssue, BoardLane, BoardMove } from '@taskcup/shared';

export function compareBoardRank(a: Pick<BoardIssue, 'id' | 'rank'>, b: Pick<BoardIssue, 'id' | 'rank'>) {
  return a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function adjacentCardRange(items: readonly BoardIssue[], anchor: string | undefined, target: string) {
  if (anchor === undefined) return;
  const first = items.findIndex(({id}) => id === anchor);
  const last = items.findIndex(({id}) => id === target);
  if (first < 0 || last < 0) return;
  return items.slice(Math.min(first, last), Math.max(first, last) + 1);
}

export function applyBoardMove(items: BoardIssue[], move: BoardMove, accepted?: BoardIssue[]) {
  const ids = new Set(move.issueIds);
  if (accepted) {
    for (const {id} of accepted) ids.add(id);
    return [...items.filter(({id}) => !ids.has(id)), ...accepted].sort(compareBoardRank);
  }

  const rest = items.filter(({id}) => !ids.has(id));
  const byId = new Map(items.map((item) => [item.id, item]));
  const moving = move.issueIds.flatMap((id) => {
    const item = byId.get(id);
    if (!item) return [];
    return [{
      ...item,
      columnId: move.columnId ?? item.columnId,
      sprintId: move.sprintId === undefined ? item.sprintId : move.sprintId,
    }];
  });
  const before = rest.findIndex(({id}) => id === move.beforeId);
  const after = rest.findIndex(({id}) => id === move.afterId);
  const at = before >= 0 ? before : after >= 0 ? after + 1 : rest.length;
  return [...rest.slice(0, at), ...moving, ...rest.slice(at)];
}

export function boardLaneRows(headers: BoardLane[], items: BoardIssue[]) {
  const byLane = new Map<string, BoardIssue[]>();
  for (const item of items) {
    const laneId = item.laneId ?? 'other';
    const lane = byLane.get(laneId) ?? [];
    lane.push(item);
    byLane.set(laneId, lane);
  }
  return headers.map(lane => ({...lane, items: byLane.get(lane.id) ?? []}));
}
