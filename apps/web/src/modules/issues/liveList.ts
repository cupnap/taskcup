import { useEffect, useMemo, useState } from 'react';
import type { IssueListItem } from '@taskcup/shared';
import { page, RequestError } from '../../client';
import { codeOf, usePages } from '../../ui/hooks';

type QuerySession = {
  active: boolean;
  revision: number;
  requests: Map<string, number>;
  queued: Set<string>;
  readFirst: boolean;
  refreshing: boolean;
};
type LiveRows = {
  session: QuerySession;
  overrides: Map<string, IssueListItem | null>;
  first?: {ids: string[]; revision: number};
  error?: string;
};

export function useLiveIssueList(path: string | null) {
  const result = usePages<IssueListItem>(path);
  const session = useMemo<QuerySession>(() => ({
    active: true, revision: 0, requests: new Map(), queued: new Set(), readFirst: false, refreshing: false,
  }), [path]);
  const [live, setLive] = useState<LiveRows>();
  const current = live?.session === session ? live : undefined;
  useEffect(() => {
    session.active = true;
    return () => {session.active = false;};
  }, [session]);

  const rows = new Map(result.items.map((row) => [row.id, row]));
  const order = [...rows.keys()];
  for (const [id, row] of current?.overrides ?? []) {
    if (!row) rows.delete(id);
    else rows.set(id, row);
  }
  // Insert newly visible rows near their neighbours, keeping loaded rows in place.
  let nextIndex = order.length;
  for (const id of [...(current?.first?.ids ?? [])].reverse()) {
    const index = order.indexOf(id);
    if (index >= 0) nextIndex = index;
    else if (rows.has(id)) order.splice(nextIndex, 0, id);
  }
  const items = order.flatMap((id) => rows.get(id) ?? []);

  async function reconcile(ids: string[], readFirst: boolean, reconnect = false) {
    if (!path) return;
    const revision = ++session.revision;
    for (const id of ids) session.requests.set(id, revision);
    try {
      const queries = [];
      for (let start = 0; start < ids.length; start += 50) {
        const filter = new URLSearchParams({ids: ids.slice(start, start + 50).join(',')});
        queries.push(page<IssueListItem>(path + '&' + filter));
      }
      const [pages, first] = await Promise.all([
        Promise.all(queries), readFirst ? page<IssueListItem>(path) : undefined,
      ]);
      if (!session.active) return;
      const fresh = new Map(pages.flatMap((next) => next.items.map((row) => [row.id, row] as const)));
      const accepted = ids.filter((id) => session.requests.get(id) === revision);
      setLive((previous) => {
        const state = previous?.session === session ? previous : undefined;
        const overrides = new Map(state?.overrides);
        for (const id of accepted) overrides.set(id, fresh.get(id) ?? null);
        for (const row of first?.items ?? []) {
          if (reconnect && (session.requests.get(row.id) ?? 0) <= revision && !fresh.has(row.id))
            overrides.set(row.id, row);
        }
        let position = state?.first;
        if (first && revision >= (position?.revision ?? 0)) {
          const ids = new Set(first.items.map(({id}) => id));
          for (const id of position?.ids ?? []) if (overrides.get(id)) ids.add(id);
          position = {ids: [...ids], revision};
        }
        return {session, overrides, first: position};
      });
    } catch (error) {
      if (!session.active) return;
      setLive((previous) => {
        const state = previous?.session === session ? previous : undefined;
        const overrides = new Map(state?.overrides);
        if (error instanceof RequestError && [403, 404].includes(error.status))
          for (const id of ids) if (session.requests.get(id) === revision) overrides.set(id, null);
        return {session, overrides, first: state?.first, error: codeOf(error)};
      });
    }
  }

  async function refresh(ids: string[], readFirst: boolean) {
    if (!session.active || !path) return;
    for (const id of ids) session.queued.add(id);
    session.readFirst ||= readFirst;
    if (session.refreshing) return;
    session.refreshing = true;
    try {
      while (session.active && (session.queued.size || session.readFirst)) {
        const batch: string[] = [];
        for (const id of session.queued) {
          batch.push(id);
          session.queued.delete(id);
          if (batch.length === 50) break;
        }
        const refreshFirst = session.readFirst;
        session.readFirst = false;
        await reconcile(batch, refreshFirst);
      }
    } finally {
      session.refreshing = false;
    }
  }

  return {
    ...result,
    items,
    error: current?.error ?? result.error,
    refresh: (id: string) => {void refresh([id], !items.some((row) => row.id === id));},
    refreshMany: (ids: string[]) => {void refresh(ids,true);},
    resync: () => {void reconcile(items.map(({id}) => id), true, true);},
  };
}
