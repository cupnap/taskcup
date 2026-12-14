import {useId, useLayoutEffect, useRef} from 'react';
import {agentActionFieldLimits} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Input} from '../../ui/components';
import {Icon} from '../../ui/icon';

export type ActionFieldRow = {id: number; name: string; path: string};
export type ActionFieldError = {
  id: number; field: 'name' | 'path';
  message: 'ai-agents.fieldInvalidName' | 'ai-agents.fieldDuplicateName' | 'ai-agents.fieldInvalidPath';
};
export const actionFieldName = (id: number) => 'action-field-name-' + id;
export const actionFieldPath = (id: number) => 'action-field-path-' + id;

export function ActionFields({rows, setRows, error, clearError}: {
  rows: ActionFieldRow[]; setRows: (update: (rows: ActionFieldRow[]) => ActionFieldRow[]) => void;
  error?: ActionFieldError; clearError: () => void;
}) {
  const {t} = useText();
  const errorId = useId();
  const nextRow = useRef(rows.reduce((max, row) => Math.max(max, row.id + 1), 0));
  const nextFocus = useRef<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (!nextFocus.current) return;
    if (nextFocus.current === 'add') addButton.current?.focus();
    else list.current?.querySelector<HTMLInputElement>('[name="' + nextFocus.current + '"]')?.focus();
    nextFocus.current = null;
  }, [rows]);

  function update(id: number, change: Partial<ActionFieldRow>) {
    setRows(current => current.map(row => row.id === id ? {...row, ...change} : row));
    if (error?.id === id) clearError();
  }

  function add() {
    const id = nextRow.current++;
    nextFocus.current = actionFieldName(id);
    setRows(current => [...current, {id, name: '', path: '$.'}]);
  }

  function remove(row: ActionFieldRow) {
    setRows(current => current.filter(candidate => candidate.id !== row.id));
    if (error?.id === row.id) clearError();
    nextFocus.current = 'add';
  }

  return <div ref={list} className="stack agent-action-fields">
    <p className="muted">{t('ai-agents.contextFieldsHelp')}</p>
    {rows.map(row => {
      const invalid = error?.id === row.id ? error.field : undefined;
      return <div key={row.id} className="agent-secret-row">
        <Input label={t('ai-agents.fieldName')} name={actionFieldName(row.id)} maxLength={63} autoComplete="off" spellCheck={false}
          value={row.name} onChange={event => update(row.id, {name: event.target.value})}
          aria-invalid={invalid === 'name' || undefined} aria-errormessage={invalid === 'name' ? errorId : undefined}/>
        <Input label={t('ai-agents.fieldPath')} name={actionFieldPath(row.id)} maxLength={256} autoComplete="off" spellCheck={false}
          value={row.path} onChange={event => update(row.id, {path: event.target.value})}
          aria-invalid={invalid === 'path' || undefined} aria-errormessage={invalid === 'path' ? errorId : undefined}/>
        <button type="button" className="icon-btn agent-secret-remove" onClick={() => remove(row)}
          aria-label={row.name ? t('ai-agents.fieldRemoveNamed', {name: row.name}) : t('ai-agents.fieldRemove')}>
          <Icon name="close"/>
        </button>
        {invalid && <p id={errorId} className="notice error" role="alert">{t(error!.message)}</p>}
      </div>;
    })}
    <button ref={addButton} type="button" className="btn agent-self-start" onClick={add} disabled={rows.length >= agentActionFieldLimits.count}>
      <Icon name="plus"/>{t('ai-agents.fieldAdd')}
    </button>
  </div>;
}
