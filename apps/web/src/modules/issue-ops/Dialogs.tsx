import type {ReactNode} from 'react';
import {useText} from '../../i18n';
import {Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {IssueDialog} from '../issues/common';

export function DialogActions({label, close, busy, disabled, danger}: {
  label: string; close: () => void; busy: boolean; disabled?: boolean; danger?: boolean;
}) {
  const {t} = useText();
  return <div className="issue-actions issue-actions-end ops-dialog-actions">
    <button type="button" className="btn" data-initial-focus={danger || undefined} onClick={close} disabled={busy}>{t('issues.cancel')}</button>
    <button type="submit" className={danger ? 'btn issue-danger' : 'btn primary'} disabled={busy || disabled}>{label}</button>
  </div>;
}

export function ConfirmIssueOperation({title, prompt, detail, close, save, danger}: {
  title: string; prompt: string; detail: string; close: () => void; save: () => Promise<void>; danger?: boolean;
}) {
  const task = useTask();
  return <IssueDialog title={title} close={() => {if (!task.busy) close();}}>
    <form className="stack ops-form" onSubmit={event => {
      event.preventDefault();
      void task.run(async () => {await save(); close();});
    }}>
      <p className="ops-prompt">{prompt}</p>
      <p className="muted">{detail}</p>
      <Notice error={task.error}/>
      <DialogActions label={title} busy={task.busy} close={close} danger={danger}/>
    </form>
  </IssueDialog>;
}

export function IssueOperationForm({title, close, save, disabled, label, children}: {
  title: string;
  close: () => void;
  save: (form: FormData) => Promise<void>;
  disabled?: boolean;
  label?: string;
  children: ReactNode;
}) {
  const task = useTask();
  return <IssueDialog title={title} close={() => {if (!task.busy) close();}}>
    <form className="stack ops-form" onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      void task.run(async () => {await save(form); close();});
    }}>
      {children}
      <Notice error={task.error}/>
      <DialogActions label={label ?? title} busy={task.busy} disabled={disabled} close={close}/>
    </form>
  </IssueDialog>;
}
