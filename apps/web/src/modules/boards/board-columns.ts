import { useEffect, useRef, useState } from 'react';
import type { Board, BoardIssue } from '@taskcup/shared';
import { get, page, RequestError } from '../../client';
import { codeOf } from '../../ui/hooks';
import { useBoardProjectEvents } from './board-events';
import {compareBoardRank} from './board-order';
import { boardPath, queryPath, type BoardCardsSearch } from './api';

type ColumnPage = {
  items: BoardIssue[];
  nextCursor: string | null;
  tail?: Pick<BoardIssue, 'id' | 'rank'>;
  busy: boolean;
  error?: string;
};

type CardPatch = {id: string; items: BoardIssue[]; visibleIds: Set<string>};
type BoardPages = {
  key: string;
  active: boolean;
  columns: Map<string, ColumnPage>;
  loading: Map<string, CardPatch[]>;
  pending: Map<string, Promise<void>>;
};

const emptyColumn: ColumnPage = {items: [], nextCursor: null, busy: false};

const cellKey = (columnId: string, laneId?: string | null) => laneId ? columnId + '/' + laneId : columnId;

function applyPatch(column: ColumnPage, cell: string, {id, items, visibleIds}: CardPatch) {
  const [columnId, laneId] = cell.split('/');
  const incoming = new Set(items.map((item) => item.id));
  const unchanged = column.items.filter((item) => item.id !== id && item.parentId !== id && !incoming.has(item.id));
  const replace = items.filter((item) => item.columnId === columnId && (!laneId || item.laneId === laneId) && (
    !column.nextCursor || visibleIds.has(item.id) || (column.tail && compareBoardRank(item, column.tail) <= 0)
  ));
  if (replace.length === 0 && unchanged.length === column.items.length) return column;
  return {...column, items: [...unchanged, ...replace].sort(compareBoardRank)};
}

export function useBoardColumns(
  board: Board, projectId: string, columnIds: string[], filters: BoardCardsSearch, revision: number, scope: string | null,
  laneIds: readonly (string | null)[] = [null],
) {
  const [snapshot, setSnapshot] = useState<{key: string; columns: Map<string, ColumnPage>}>();
  const current = useRef<BoardPages>(null);
  const cardsPath = boardPath(board.id) + '/cards';
  const query = queryPath('', filters);
  const columnsKey = columnIds.join(',');
  const key = JSON.stringify([cardsPath, query, columnsKey, revision, scope, board.version]);
  const cellsKey = laneIds.flatMap(laneId => columnIds.map(columnId => cellKey(columnId, laneId))).join(',');
  const presentation = board.presentation;
  const usesIssueRules = !!(board.filterId || filters.quickFilterId?.length ||
    board.swimlanes === 'query' && presentation?.lanes?.length ||
    presentation?.colors?.mode === 'query' ||
    board.kind === 'kanban' && presentation?.kanbanSubFilter);

  function publish(session: BoardPages) {
    if (session.active) setSnapshot({key: session.key, columns: new Map(session.columns)});
  }

  async function load(session: BoardPages, cell: string) {
    const [columnId, laneId] = cell.split('/');
    const column = session.columns.get(cell);
    if (column?.busy) return;
    session.columns.set(cell, {...(column ?? emptyColumn), busy: true, error: undefined});
    const changes: CardPatch[] = [];
    session.loading.set(cell, changes);
    publish(session);
    try {
      const path = cardsPath + query + (query ? '&' : '?') + 'columnId=' + columnId
        + (laneId ? '&laneId=' + encodeURIComponent(laneId) : '');
      const items = new Map(column?.items.map((item) => [item.id, item]));
      let next = await page<BoardIssue>(path, column?.nextCursor ?? undefined);
      // A rebalance can move cards already on screen past the old cursor.
      while (session.active && next.nextCursor && next.items.every(({id}) => items.has(id))) {
        for (const item of next.items) items.set(item.id, item);
        next = await page<BoardIssue>(path, next.nextCursor);
      }
      if (!session.active) return;
      for (const item of next.items) items.set(item.id, item);
      const fetched = {
        items: [...items.values()].sort(compareBoardRank), tail: next.items.at(-1) ?? column?.tail,
        nextCursor: next.nextCursor, busy: false,
      };
      session.columns.set(cell, changes.reduce<ColumnPage>((result, change) => applyPatch(result, cell, change), fetched));
    } catch (cause) {
      if (!session.active) return;
      session.columns.set(cell, {...(session.columns.get(cell) ?? emptyColumn), busy: false, error: codeOf(cause)});
    } finally {
      session.loading.delete(cell);
      publish(session);
    }
  }

  useEffect(() => {
    if (scope === null) return;
    const session: BoardPages = {
      key, active: true, columns: new Map(), loading: new Map(), pending: new Map(),
    };
    current.current = session;
    return () => {session.active = false; current.current = null;};
  }, [key]);

  useEffect(() => {
    const session = current.current;
    if (session?.key !== key) return;
    for (const cell of cellsKey.split(',').filter(Boolean))
      if (!session.columns.has(cell)) void load(session, cell);
  }, [key, cellsKey]);

  function patch(session: BoardPages, id: string, items: BoardIssue[]) {
    const visibleIds = new Set([...session.columns.values()].flatMap((column) => column.items.map((item) => item.id)));
    const change = {id, items, visibleIds};
    for (const [columnId, column] of session.columns) {
      session.columns.set(columnId, applyPatch(column, columnId, change));
      session.loading.get(columnId)?.push(change);
    }
    publish(session);
  }

  async function update(id: string) {
    const session = current.current;
    if (session?.key !== key) return;
    const latest = () => session.active && session.pending.get(id) === request;
    const request: Promise<void> = get<{items: BoardIssue[]}>(cardsPath + '/' + id + query).then(({items}) => {
      if (latest()) patch(session, id, items);
    }, cause => {
      if (latest() && cause instanceof RequestError && cause.status === 404) patch(session, id, []);
    }).finally(() => {
      if (latest()) session.pending.delete(id);
    });
    session.pending.set(id, request);
    // A move waits for the displayed card. An event can supersede its read
    // before it finishes, so wait for the read that will actually publish it.
    let remaining: Promise<void> | undefined = request;
    while (remaining) {
      await remaining;
      remaining = session.active ? session.pending.get(id) : undefined;
    }
  }

  useBoardProjectEvents(projectId, board, (event) => {
    const session = current.current;
    if (session?.key !== key) return;
    if (event.type === 'issue.deleted') {
      session.pending.delete(event.payload.issueId);
      patch(session, event.payload.issueId, []);
    } else if (
      event.type === 'board.rank.rebalanced' || event.type === 'issue.created' || event.type === 'customfields.values.changed' ||
      event.type === 'issue.attachment.deleted' && board.kind === 'business' ||
      event.type === 'issue.updated' && (board.kind !== 'scrum' || event.payload.fields.some(field => field !== 'sprint'))) {
      // Sprint completion emits per-issue updates and a sprint event. The new active sprint sets the page scope.
      void update(event.payload.issueId);
    } else if (usesIssueRules && event.type !== 'issue.updated' && 'issueId' in event.payload &&
      typeof event.payload.issueId === 'string' &&
      /^(issue\.|issue-extras\.|worklog\.)/.test(event.type)) {
      void update(event.payload.issueId);
    }
  });

  const columns = snapshot?.key === key ? snapshot.columns : undefined;
  const visibleCells = new Set(cellsKey.split(','));
  const items = columns ? [...columns].flatMap(([cell, page]) => visibleCells.has(cell) ? page.items : []) : [];
  return {
    column: (id: string, laneId?: string | null) => columns?.get(cellKey(id, laneId)) ?? emptyColumn,
    items,
    more: (id: string, laneId?: string | null) => {
      const session = current.current;
      if (session?.key === key) void load(session, cellKey(id, laneId));
    },
    update,
  };
}
