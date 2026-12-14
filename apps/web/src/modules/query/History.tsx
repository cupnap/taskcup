import {useCallback, useMemo, useState} from 'react';
import {useText} from '../../i18n';
import {IssueDialog} from '../issues/common';
import {queryHistoryKey} from './history-storage';

const maxEntries = 20;
function read(key: string) {
  try {
    const entries: unknown = JSON.parse(window.localStorage.getItem(key) ?? '[]');
    if (Array.isArray(entries)) return entries.filter(
      (item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 8192,
    ).slice(0, maxEntries);
  } catch { /* Storage can be unavailable. */ }
  return [];
}

export function useQueryHistory(userId: string | undefined) {
  const key = userId ? queryHistoryKey(userId) : '';
  const stored = useMemo(() => key ? read(key) : [], [key]);
  const [state, setState] = useState<{key: string; entries: string[]}>();
  const entries = state?.key === key ? state.entries : stored;
  const write = useCallback((next: string[]) => {
    if (!key) return;
    setState({key, entries: next});
    try {
      if (next.length) window.localStorage.setItem(key, JSON.stringify(next));
      else window.localStorage.removeItem(key);
    } catch { /* Keep the open tab usable when storage is unavailable. */ }
  }, [key]);
  const record = useCallback((source: string) => {
    const query = source.trim();
    if (query && query.length <= 8192)
      write([query, ...entries.filter(entry => entry !== query)].slice(0, maxEntries));
  }, [entries, write]);
  return {entries, record, clear: () => write([])};
}

export function QueryHistory({entries, choose, clear, close}: {
  entries: string[];
  choose: (query: string) => void;
  clear: () => void;
  close: () => void;
}) {
  const {t} = useText();
  return (
    <IssueDialog title={t('query.history')} close={close}>
      {entries.length ? <>
        <ul className="query-history">
          {entries.map((query, index) => (
            <li key={query}>
              <button type="button" data-initial-focus={index === 0 || undefined} onClick={() => choose(query)}>
                {query}
              </button>
            </li>
          ))}
        </ul>
        <div className="query-save-actions">
          <button type="button" className="text-btn" onClick={clear}>{t('query.historyClear')}</button>
        </div>
      </> : <p className="query-muted" role="status">{t('query.historyEmpty')}</p>}
    </IssueDialog>
  );
}
