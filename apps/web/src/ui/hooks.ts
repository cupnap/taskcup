import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { MessageKey } from '../i18n';
import type { Page } from '@taskcup/shared';
import { get, page, RequestError } from '../client';

// The server names the hidden fields to an administrator, and the message shows them.
export function codeOf(error: unknown) {
  if (!(error instanceof RequestError)) return 'UNKNOWN';
  const {closedFields} = (error.details ?? {}) as {closedFields?: string[]};
  return error.code === 'WORKFLOW_FIELD_CLOSED' && closedFields ? error.code + ':' + closedFields.join(', ') : error.code;
}

type ReadResult<T> = {data: T} | {error: string};
export const SnapshotReads = createContext<{
  resource: <T>(path: string) => Promise<T>;
  page: <T>(path: string) => Promise<Page<T>>;
} | null>(null);
type Polling<T> = {
  interval: number;
  firstDelay?: number;
  until?: (data: T | undefined) => boolean;
};

function readWithPolling<T>(
  read: (options: {background: boolean}) => Promise<T>,
  update: (result: ReadResult<T>) => void,
  polling?: Polling<T>,
) {
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function load(background: boolean) {
    const result: ReadResult<T> = await read({background}).then(
      data => ({data}), error => ({error:codeOf(error)}),
    );
    if (!active) return;
    update(result);
    if (polling && !polling.until?.('data' in result ? result.data : undefined))
      timer = setTimeout(() => void load(true), polling.interval);
  }
  if (polling?.firstDelay !== undefined) timer = setTimeout(() => void load(true), polling.firstDelay);
  else void load(false);
  return () => {
    active = false;
    clearTimeout(timer);
  };
}

export function useResource<T>(path: string | null, polling?: Polling<T>, revision?: number) {
  const snapshot = useContext(SnapshotReads);
  const [state, set] = useState<{
    path: string | null;
    revision?: number;
    data?: T;
    error?: string;
  }>({
    path, revision,
  });
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion((value) => value + 1), []);
  useEffect(() => {
    if (revision !== undefined)
      set(current => current.path === path && current.revision === revision ? current : {path, revision});
    if (!path) return;
    return readWithPolling(options => snapshot ? snapshot.resource<T>(path) : get<T>(path,options),
      result => set({path,revision,...result}), snapshot ? undefined : polling);
  }, [path, version, polling, revision, snapshot]);
  return {
    ...(state.path === path && state.revision === revision ? {path, data: state.data, error: state.error} : {}),
    refresh,
  };
}
export function usePages<T>(path: string | null, version = 0, {
  polling, backgroundFirstPage = false, pageSize,
}: {polling?: Polling<Page<T>>; backgroundFirstPage?: boolean; pageSize?: number} = {}) {
  const snapshot = useContext(SnapshotReads);
  const [cursor, setCursor] = useState<{
    path: string;
    version: number;
    value: string;
  }>();
  const [state, set] = useState<{
    path: string;
    version: number;
    page?: Page<T>;
    error?: string;
    busy?: boolean;
  }>();
  const value =
    cursor?.path === path && cursor?.version === version
      ? cursor.value
      : undefined;
  useEffect(() => {
    if (!path) return;
    set((old) => ({
      path,
      version,
      page:
        old?.path === path && old.version === version ? old.page : undefined,
      busy: true,
    }));
    return readWithPolling(({background}) => snapshot ? snapshot.page<T>(path) :
      page<T>(path,value,{background:background || (!value && backgroundFirstPage), ...(pageSize && {pageSize})}), result => {
      if ('error' in result) {
        set(old => ({...old,path,version,busy:false,error:result.error}));
        return;
      }
      set(old => ({
        path, version,
        page: {
          items: value ? [...(old?.page?.items ?? []), ...result.data.items] : result.data.items,
          nextCursor: result.data.nextCursor,
        },
      }));
    }, value || snapshot ? undefined : polling);
  }, [path, version, value, polling, backgroundFirstPage, pageSize, snapshot]);
  const current =
    state?.path === path && state?.version === version ? state : undefined;
  function more() {
    if (path && current?.page?.nextCursor)
      setCursor({ path, version, value: current.page.nextCursor });
  }
  return {
    items: current?.page?.items ?? [],
    loaded: !!current?.page,
    busy: !!current?.busy,
    hasMore: !!current?.page?.nextCursor,
    more,
    error: current?.error,
  };
}
export function useTask() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [success, setSuccess] = useState<MessageKey>();
  const run = useCallback(
    async (task: () => Promise<void>, message?: MessageKey) => {
      setError(undefined);
      setSuccess(undefined);
      setBusy(true);
      try {
        await task();
        setSuccess(message);
      } catch (cause) {
        setError(codeOf(cause));
      } finally {
        setBusy(false);
      }
    },
    [],
  );
  function clear() {
    setError(undefined);
    setSuccess(undefined);
  }
  return { run, busy, error, success, clear };
}
