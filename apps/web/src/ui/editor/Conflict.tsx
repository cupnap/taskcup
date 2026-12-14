import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useText } from '../../i18n';
import type { DraftValue } from './drafts';
import { useDraft } from './useDraft';
import './conflict.css';

export function useVersionedDraft(key: string | undefined, saved: DraftValue, version: number | undefined, start = saved) {
  const [initial, setInitial] = useState(saved);
  const [value, setValue] = useState(start);
  const [base, setBase] = useState(version);
  const [conflict, setConflict] = useState(false);
  const draft = useDraft(key, initial, value, setValue, base);
  return {
    initial,
    value,
    setValue,
    conflict,
    stale: version !== undefined && base !== version,
    draft: {
      ...draft,
      restore() {
        const restored = draft.pending;
        if (!restored) return;
        draft.restore();
        setBase(restored.baseVersion);
        if (version !== undefined && restored.baseVersion !== version) setConflict(true);
      },
    },
    raise: () => setConflict(true),
    keepMine() {
      setBase(version);
      setConflict(false);
    },
    takeCurrent() {
      setInitial(saved);
      setBase(version);
      setConflict(false);
      draft.replace(saved);
    },
  };
}

export function ConflictPanel({current, mine, busy, keepMine, takeCurrent}: {
  current: ReactNode; mine: ReactNode; busy?: boolean; keepMine: () => void; takeCurrent: () => void;
}) {
  const {t} = useText();
  const id = useId();
  const [comparing, setComparing] = useState(false);
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => {first.current?.focus();}, []);
  return (
    <div className="rt-conflict" role="alert" aria-labelledby={id + 'title'} aria-describedby={id + 'text'}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        setComparing(false);
      }}>
      <strong id={id + 'title'}>{t('issues.conflict.title')}</strong>
      <span id={id + 'text'}>{t('issues.conflict.text')}</span>
      <span className="rt-draft-actions" role="group" aria-label={t('issues.conflict.actions')}>
        <button ref={first} type="button" className="btn" aria-expanded={comparing}
          onClick={() => setComparing((open) => !open)}>
          {t('issues.conflict.compare')}
        </button>
        <button type="button" className="btn primary" disabled={busy} onClick={keepMine}>{t('issues.conflict.keepMine')}</button>
        <button type="button" className="btn" disabled={busy} onClick={takeCurrent}>{t('issues.conflict.takeCurrent')}</button>
      </span>
      {comparing && (
        <div className="rt-conflict-compare">
          <section aria-label={t('issues.conflict.current')}>
            <h4>{t('issues.conflict.current')}</h4>
            {current}
          </section>
          <section aria-label={t('issues.conflict.mine')}>
            <h4>{t('issues.conflict.mine')}</h4>
            {mine}
          </section>
        </div>
      )}
    </div>
  );
}
