import { useEffect, useRef, useState } from 'react';
import type { Page, QueryIssue } from '@taskcup/shared';
import { get, RequestError } from '../../client';

type Hits = Page<QueryIssue> & { count: number };
type State = { path: string; version: number; data?: Hits; busy: boolean; error?: RequestError };
export function useQueryPage(q: string, columns: string, enabled: boolean, filterId?: string, loaded?: (q: string) => void) {
  const path = '/query/search?' + new URLSearchParams({q, columns, limit: '50',...(filterId && {filterId})});
  const onLoaded = useRef(loaded);
  useEffect(() => { onLoaded.current = loaded; }, [loaded]);
  const [version, setVersion] = useState(0);
  const [cursor, setCursor] = useState<{ path: string; version: number; value: string }>();
  const value = cursor?.path === path && cursor.version === version ? cursor.value : undefined;
  const [state, setState] = useState<State>();
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const current = (s: State | undefined) => (s?.path === path && s.version === version ? s.data : undefined);
    const url = value ? path + '&' + new URLSearchParams({cursor: value}) : path;
    setState((s) => ({ path, version, busy: true, data: current(s) }));
    void get<Hits>(url).then(
      (page) => {
        if (!active) return;
        if (!value) onLoaded.current?.(q);
        setState((s) => ({
          path,
          version,
          busy: false,
          data: { ...page, items: value ? [...(current(s)?.items ?? []), ...page.items] : page.items },
        }));
      },
      (e) => {
        if (active)
          setState({
            path,
            version,
            busy: false,
            error: e instanceof RequestError ? e : new RequestError('UNKNOWN', 0),
          });
      },
    );
    return () => {
      active = false;
    };
  }, [version, path, value, enabled, q]);
  const current = enabled && state?.path === path && state.version === version ? state : undefined;
  return {
    ...current,
    refresh: () => setVersion((v) => v + 1),
    more: () => {
      if (current?.data?.nextCursor && !current.busy)
        setCursor({ path, version, value: current.data.nextCursor });
    },
  };
}
