import { useEffect, useId, useRef, type ReactNode } from 'react';
import type { Project } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Icon } from '../../ui/icon';

export function editorAccess(project: Pick<Project, 'actions' | 'readActions' | 'archived'>) {
  const view = (project.readActions ?? project.actions).includes('editor.manage');
  return {view, write: view && !project.archived && project.actions.includes('editor.manage')};
}

export function SettingsHeading({title, intro, children}: {title: string; intro: string; children?: ReactNode}) {
  return (
    <header className="editor-heading">
      <div>
        <h2>{title}</h2>
        <p>{intro}</p>
      </div>
      {children}
    </header>
  );
}

export function EditorDialog({title, close, busy, children}: {
  title: string; close: () => void; busy?: boolean; children: ReactNode;
}) {
  const {t} = useText();
  const heading = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    node?.querySelector<HTMLElement>('.editor-dialog-body :is(input, textarea, button)')?.focus();
    return () => node?.close();
  }, []);
  return (
    <dialog ref={dialog} className="editor-dialog" aria-labelledby={heading} onCancel={(event) => {
      event.preventDefault();
      if (!busy) close();
    }}>
      <header className="editor-dialog-header">
        <h2 id={heading}>{title}</h2>
        <button className="icon-btn" type="button" aria-label={t('workspace.close')} onClick={close} disabled={busy}><Icon name="close"/></button>
      </header>
      <div className="editor-dialog-body">{children}</div>
    </dialog>
  );
}
