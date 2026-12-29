import {useCallback, useContext, useEffect, useRef, useState} from 'react';
import type {Page} from '@taskcup/shared';
import {get, page} from '../client';
import {codeOf, SnapshotReads} from './hooks';

const defaultPageSize = 50;
const largestPage = 100;

type Rows<T> = {path: string; revision: number; items: T[]; nextCursor: string | null; error?: string};
type Failure = {path: string; revision: number; items?: undefined; error: string};
type Continuation = {path: string; revision: number; from: number; cursor: string};

// A new revision rereads the rows in place: what is on screen stays until the answer arrives.
// Rows disappear when the reread fails, because access to them may have been withdrawn.
export function useSteadyPages<T>(path: string | null, revision = 0) {
  const snapshot = useContext(SnapshotReads);
  const [state, set] = useState<Rows<T> | Failure>();
  const [continuation, proceed] = useState<Continuation>();
  const wanted = useRef({path, count: 0});

  useEffect(() => {
    if (wanted.current.path !== path) wanted.current = {path, count: 0};
    if (!path) return;
    let active = true;
    const background = wanted.current.count > 0;
    const pageSize = wanted.current.count > defaultPageSize ? largestPage : defaultPageSize;
    async function reread(source: string) {
      const items: T[] = [];
      let cursor: string | undefined;
      do {
        const result: Page<T> = await (snapshot ? snapshot.page<T>(source) : page<T>(source, cursor, {background, pageSize}));
        if (!active) return;
        items.push(...result.items);
        cursor = result.nextCursor ?? undefined;
      } while (cursor && items.length < wanted.current.count);
      wanted.current.count = items.length;
      set({path: source, revision, items, nextCursor: cursor ?? null});
    }
    reread(path).catch((error: unknown) => {
      if (!active) return;
      wanted.current.count = 0;
      set({path, revision, error: codeOf(error)});
    });
    return () => {active = false;};
  }, [path, revision, snapshot]);

  useEffect(() => {
    if (!continuation || continuation.path !== path || continuation.revision !== revision) return;
    let active = true;
    page<T>(continuation.path, continuation.cursor).then(result => {
      if (!active) return;
      set(current => {
        if (!current?.items || current.items.length !== continuation.from) return current;
        return {path: continuation.path, revision, items: [...current.items, ...result.items], nextCursor: result.nextCursor};
      });
    }, (error: unknown) => {
      if (!active) return;
      wanted.current.count = continuation.from;
      set(current => current && {...current, error: codeOf(error)});
      proceed(undefined);
    });
    return () => {active = false;};
  }, [continuation, path, revision]);

  const current = path !== null && state?.path === path ? state : undefined;
  const items = current?.items ?? [];
  const nextCursor = current?.items && current.nextCursor;
  const continuing = !!nextCursor && continuation?.path === path && continuation.from === items.length;
  function more() {
    if (!path || !nextCursor || continuing || !current) return;
    wanted.current.count = items.length + 1;
    proceed({path, revision: current.revision, from: items.length, cursor: nextCursor});
  }
  return {
    items,
    loaded: !!current?.items,
    busy: (!!path && !current) || continuing,
    hasMore: !!nextCursor,
    more,
    error: current?.error,
  };
}

export function useSteadyResource<T>(path: string | null, revision = 0) {
  const snapshot = useContext(SnapshotReads);
  const [state, set] = useState<{path: string; data?: T; error?: string}>();
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion(value => value + 1), []);
  useEffect(() => {
    if (!path) return;
    let active = true;
    (snapshot ? snapshot.resource<T>(path) : get<T>(path)).then(
      data => {if (active) set({path, data});},
      (error: unknown) => {if (active) set({path, error: codeOf(error)});},
    );
    return () => {active = false;};
  }, [path, revision, snapshot, version]);
  const current = path !== null && state?.path === path ? state : undefined;
  return {data: current?.data, error: current?.error, refresh};
}
