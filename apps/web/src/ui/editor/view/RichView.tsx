import { useMemo, useState } from 'react';
import type { RichDocument } from '@taskcup/shared';
import { useText } from '../../../i18n';
import { Blocks } from './blocks';
import { ViewContext, type ViewMedia, type ViewTools } from './context';
import '../view.css';

type TaskState = 'TODO' | 'DONE';
export type RichViewProps = {
  document: RichDocument;
  mentionName?: (id: string) => string | undefined;
  media?: (id: string) => ViewMedia | undefined;
  onToggleTask?: (localId: string, state: TaskState) => Promise<void>;
  className?: string;
};

export function RichView({document, mentionName, media, onToggleTask, className}: RichViewProps) {
  const {t} = useText();
  const [overrides, setOverrides] = useState<{document: RichDocument; states: Map<string, TaskState>}>();
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [failed, setFailed] = useState(false);
  const states = overrides?.document === document ? overrides.states : undefined;
  const tools = useMemo<ViewTools>(() => ({
    mentionName: mentionName ?? (() => undefined),
    media: media ?? (() => undefined),
    taskState: (localId, state) => states?.get(localId) ?? state,
    isBusy: (localId) => busy.has(localId),
    toggleTask: onToggleTask && ((localId, state) => {
      const before = states?.get(localId);
      const done = () => setBusy((current) => {
        const next = new Set(current);
        next.delete(localId);
        return next;
      });
      setFailed(false);
      setBusy((current) => new Set(current).add(localId));
      setOverrides((current) => ({
        document, states: new Map(current?.document === document ? current.states : undefined).set(localId, state),
      }));
      onToggleTask(localId, state).then(done, () => {
        setOverrides((current) => {
          if (current?.document !== document) return current;
          const next = new Map(current.states);
          if (before === undefined) next.delete(localId);
          else next.set(localId, before);
          return {document, states: next};
        });
        done();
        setFailed(true);
      });
    }),
  }), [mentionName, media, states, busy, onToggleTask, document]);
  return (
    <ViewContext.Provider value={tools}>
      <div className={'issue-markdown rt-view' + (className ? ' ' + className : '')}>
        <Blocks nodes={document.content} />
      </div>
      {failed && <p role="alert" className="notice error">{t('issues.editor.checklistFailed')}</p>}
    </ViewContext.Provider>
  );
}
