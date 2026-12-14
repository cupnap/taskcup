import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useText } from '../../i18n';
import { clearDraft, draftWriteGuard, readDraft, writeDraft, type DraftValue } from './drafts';

export const sameValue = (a: DraftValue, b: DraftValue) =>
  JSON.stringify(a.commentVisibility) === JSON.stringify(b.commentVisibility) &&
  (a.doc ? JSON.stringify(a.doc) === JSON.stringify(b.doc) : !b.doc && a.text === b.text);
export const blankValue = (value: DraftValue) => value.doc ? !value.doc.content.length : !value.text.trim();

function onlyValue(value: DraftValue): DraftValue {
  const metadata = value.commentVisibility ? {commentVisibility:value.commentVisibility} : {};
  return value.doc ? {doc:value.doc,...metadata} : {text:value.text,...metadata};
}

export function useDraft(
  key: string | undefined, initial: DraftValue, value: DraftValue, apply: (value: DraftValue) => void, baseVersion?: number,
) {
  function loadPending() {
    const draft = key ? readDraft(key) : undefined;
    const pending = draft && !sameValue(draft, initial) && Boolean(draft.doc) === Boolean(initial.doc) ? draft : undefined;
    return {key, pending};
  }
  const [stored, setStored] = useState(loadPending);
  // An editor can acquire its draft key after its settings have loaded.
  if (stored.key !== key) setStored(loadPending());
  const {pending} = stored;
  const [revision, setRevision] = useState(0);
  const finished = useRef(false);
  const canWrite = useMemo(() => draftWriteGuard(key), [key]);
  const latest = useRef({value, initial, pending, key, baseVersion, canWrite});
  useEffect(() => {latest.current = {value, initial, pending, key, baseVersion, canWrite};});
  const flush = useCallback(() => {
    const {value: current, initial: start, pending: waiting, key: storageKey, baseVersion: base, canWrite: allowed} = latest.current;
    if (!storageKey || waiting || finished.current || allowed?.() === false) return;
    if (sameValue(current, start) || blankValue(current)) clearDraft(storageKey);
    else writeDraft(storageKey, onlyValue(current), base);
  }, []);
  useEffect(() => {
    if (!key || pending) return;
    const timer = window.setTimeout(flush, 300);
    return () => window.clearTimeout(timer);
  }, [key, pending, value, flush]);
  useEffect(() => {
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [flush]);
  return {
    pending,
    revision,
    restore() {
      if (!pending) return;
      apply(onlyValue(pending));
      setStored({key, pending: undefined});
      setRevision((current) => current + 1);
    },
    replace(next: DraftValue) {
      if (key) clearDraft(key);
      apply(next);
      setStored({key, pending: undefined});
      setRevision((current) => current + 1);
    },
    discard() {
      if (key) clearDraft(key);
      setStored({key, pending: undefined});
    },
    finish() {
      finished.current = true;
      if (key) clearDraft(key);
    },
  };
}

export function DraftBanner({savedAt, restore, discard}: {savedAt: string; restore: () => void; discard: () => void}) {
  const {t, date} = useText();
  return (
    <div className="rt-draft" role="status">
      <span>{t('issues.editor.draftFound', {time: date(savedAt)})}</span>
      <span className="rt-draft-actions">
        <button type="button" className="btn issue-small-button" onClick={restore}>{t('issues.editor.draftRestore')}</button>
        <button type="button" className="text-btn" onClick={discard}>{t('issues.editor.draftDiscard')}</button>
      </span>
    </div>
  );
}

export function DiscardConfirm({discard, keep}: {discard: () => void; keep: () => void}) {
  const {t} = useText();
  const id = useId();
  return (
    <div className="rt-confirm" role="alertdialog" aria-labelledby={id + 'title'} aria-describedby={id + 'text'}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        keep();
      }}>
      <strong id={id + 'title'}>{t('issues.editor.discardTitle')}</strong>
      <span id={id + 'text'}>{t('issues.editor.discardText')}</span>
      <span className="rt-draft-actions">
        <button type="button" className="btn issue-danger" autoFocus onClick={discard}>{t('issues.editor.discardConfirm')}</button>
        <button type="button" className="btn" onClick={keep}>{t('issues.editor.discardKeep')}</button>
      </span>
    </div>
  );
}
