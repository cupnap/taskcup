import {useState} from 'react';
import type {MessageKey} from '../../i18n';
import {useText} from '../../i18n';
import {Field, Notice} from '../../ui/components';
import {IssueDialog} from '../issues/common';
import type {ExportChoice} from './ExportActions';

export function BackgroundExport({groups, available, busy, error, submit, close}: {
  groups: readonly {label: MessageKey; choices: readonly ExportChoice[]}[];
  available: boolean;
  busy: boolean;
  error?: string;
  submit: (choice: ExportChoice) => void;
  close: () => void;
}) {
  const {t} = useText();
  const options = groups.flatMap(group => group.choices);
  const [selection, setSelection] = useState(options[0]!.label);
  const choice = options.find(option => option.label === selection);
  return <IssueDialog title={t('export.backgroundHeading')} close={close}>
    <form className="export-background-form" onSubmit={event => {
      event.preventDefault();
      if (available && !busy && choice) submit(choice);
    }}>
      <Field label={t('export.exportFormat')} hint="export.backgroundHint">
        <select value={selection} data-initial-focus onChange={event => {
          const option = options.find(option => option.label === event.currentTarget.value);
          if (option) setSelection(option.label);
        }} disabled={busy}>
          {groups.map(group => <optgroup key={group.label} label={t(group.label)}>
            {group.choices.map(option => <option key={option.label} value={option.label}>{t(option.label)}</option>)}
          </optgroup>)}
        </select>
      </Field>
      <Notice error={error} />
      <div className="button-row">
        <button type="submit" className="btn primary" disabled={!available || busy || !choice}>{t('export.enqueue')}</button>
        <button type="button" className="btn" onClick={close} disabled={busy}>{t('workspace.cancel')}</button>
      </div>
    </form>
  </IssueDialog>;
}
