import type { BoardIssue } from '@taskcup/shared';

export type BacklogSection = {id: string | null; kind: 'sprint'} | {id: string; kind: 'column'};
export type BacklogDestination = {section: BacklogSection; name: string};
export type BacklogAnchors = {beforeId?: string; afterId?: string};
export type BacklogPlacement = BacklogAnchors & {
  target: BacklogSection;
  items: readonly BoardIssue[];
  committed?: boolean;
};
export type EpicPlacement = {
  items: readonly BoardIssue[];
  id: string | null;
  name: string | null;
  color?: string | null;
  committed?: boolean;
};

export function applyBacklogPlacement(
  items: BoardIssue[],
  section: BacklogSection,
  placement?: BacklogPlacement,
) {
  if (!placement) return items;
  const movedIds = new Set(placement.items.map(({id}) => id));
  const remaining = items.filter(({id}) => !movedIds.has(id));
  if (section.kind !== placement.target.kind || section.id !== placement.target.id) return remaining;
  const anchor = remaining.findIndex(({id}) => id === (placement.beforeId ?? placement.afterId));
  const index = anchor < 0 ? remaining.length : anchor + (placement.afterId ? 1 : 0);
  const moved = placement.items.map((item) => section.kind === 'sprint'
    ? {...item, sprintId: section.id}
    : {...item, columnId: section.id},
  );
  return [...remaining.slice(0, index), ...moved, ...remaining.slice(index)];
}

export function applyEpicPlacement(items: BoardIssue[], placement: EpicPlacement | undefined, filter?: string) {
  if (!placement) return items;
  const moved = new Set(placement.items.map(({id}) => id));
  return items.flatMap((item) => {
    if (!moved.has(item.id)) return [item];
    if (filter && filter !== (placement.id ?? 'none')) return [];
    return [{...item, epicId: placement.id, epicName: placement.name, epicColor: placement.color ?? null}];
  });
}
