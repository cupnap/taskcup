import type { CustomFieldDefinition } from '@taskcup/shared';
import { command } from '../../client';
import { useText } from '../../i18n';
import { Notice } from '../../ui/components';
import { useTask } from '../../ui/hooks';
import { IssueDialog } from '../issues/common';

const decisions = {
  'show-again': {title: 'customfields.namedShowAgain', text: 'customfields.showAgainConfirm', action: 'customfields.showAgain'},
  'confirm-rules': {title: 'customfields.namedConfirmRules', text: 'customfields.confirmRulesText', action: 'customfields.confirmRules'},
} as const;
export type FieldDecisionKind = keyof typeof decisions;

// What only an administrator decides about a field that the source closed.
export function FieldDecision({kind,path,field,close,done}: {kind: FieldDecisionKind; path: string; field: CustomFieldDefinition; close: () => void; done: () => void}) {
  const {t} = useText();
  const task = useTask();
  const {title,text,action} = decisions[kind];
  return <IssueDialog title={t(title,{name:field.name})} close={() => { if (!task.busy) close(); }}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      void task.run(async () => {
        await command(path + '/' + field.id + '/' + kind);
        done();
      });
    }}>
      <p>{t(text,{name:field.name})}</p>
      <Notice error={task.error}/>
      <div className="issue-actions issue-actions-end">
        <button type="button" className="btn" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
        <button className="btn primary" type="submit" disabled={task.busy}>{t(action)}</button>
      </div>
    </form>
  </IssueDialog>;
}
