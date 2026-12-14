import {useId, useLayoutEffect, useRef, useState, type FormEvent, type Ref} from 'react';
import {agentActionFieldSchema, agentProfileInputSchema, agentProfileUpdateSchema, agentSecretLimits, agentSecretNameSchema, type AgentStudio} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Field, Input, Notice} from '../../ui/components';
import type {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {ActionFields, actionFieldName, actionFieldPath, type ActionFieldError, type ActionFieldRow} from './ActionFields';

type SecretRow = {id: number; name: string; configured: boolean};
type SecretError = {
  id: number;
  field: 'name' | 'value';
  message: 'ai-agents.secretInvalidName' | 'ai-agents.secretDuplicateName' | 'ai-agents.secretInvalidValue' | 'ai-agents.secretRebindValue';
};
const secretName = (id: number) => 'secret-name-' + id;
const secretValue = (id: number) => 'secret-value-' + id;

function SecretInputs({builtIn,rows,actionChanged,bearerSecret,secretError,errorId,addButton,setName,removeSecret,clearSecretError,addSecret}: {
  builtIn:boolean; rows:SecretRow[]; actionChanged:boolean; bearerSecret:string; secretError?:SecretError; errorId:string;
  addButton:Ref<HTMLButtonElement>; setName:(id:number,name:string)=>void; removeSecret:(row:SecretRow)=>void;
  clearSecretError:()=>void; addSecret:()=>void;
}) {
  const {t}=useText();
  return <fieldset className="agent-credentials">
      <legend>{t('ai-agents.secrets')}</legend>
      <p>{t('ai-agents.secretsHelp')}</p>
      {builtIn && <p>{t('ai-agents.answerSafeguard')}</p>}
      {rows.map(row => {
        const requiresValue = row.configured && actionChanged && row.name === bearerSecret;
        const error = secretError?.id === row.id && (requiresValue || secretError.message !== 'ai-agents.secretRebindValue')
          ? secretError : undefined;
        return <div key={row.id} className="agent-secret-row">
          {row.configured
            ? <div className="agent-secret-identity">
              <code>{row.name}</code><span>{t('ai-agents.secretConfigured')}</span>
            </div>
            : <Input label={t('ai-agents.secretName')} name={secretName(row.id)} maxLength={63} autoComplete="off"
              spellCheck={false} value={row.name} onChange={event => setName(row.id, event.target.value)}
              aria-invalid={error?.field === 'name' || undefined} aria-errormessage={error?.field === 'name' ? errorId : undefined}/>}
          <Input label={t(row.configured ? 'ai-agents.secretNewValue' : 'ai-agents.secretValue')}
            name={secretValue(row.id)} type="password" autoComplete="new-password" maxLength={agentSecretLimits.length}
            hint={requiresValue && !error ? 'ai-agents.secretRebindValue' : undefined}
            placeholder={row.configured && !requiresValue ? t('ai-agents.secretKeepValue') : undefined}
            aria-invalid={error?.field === 'value' || undefined} aria-errormessage={error?.field === 'value' ? errorId : undefined}
            onChange={() => {if (error?.field === 'value') clearSecretError();}}/>
          <button type="button" className="icon-btn agent-secret-remove" onClick={() => removeSecret(row)}
            aria-label={row.name ? t('ai-agents.secretRemoveNamed', {name: row.name}) : t('ai-agents.secretRemove')}>
            <Icon name="close"/>
          </button>
          {error && <p id={errorId} className="notice error" role="alert">{t(error.message)}</p>}
        </div>;
      })}
      <button ref={addButton} type="button" className="btn agent-self-start" onClick={addSecret} disabled={rows.length >= agentSecretLimits.count}>
        <Icon name="plus"/>{t('ai-agents.secretAdd')}
      </button>
    </fieldset>;
}

function validateActionFields(fieldRows:readonly ActionFieldRow[]) {
  const names = new Set<string>();
  for (const {id, name, path} of fieldRows) {
    if (!agentActionFieldSchema.shape.name.safeParse(name).success)
      return {id, field: 'name', message: 'ai-agents.fieldInvalidName'} as const;
    if (names.has(name)) return {id, field: 'name', message: 'ai-agents.fieldDuplicateName'} as const;
    names.add(name);
    if (!agentActionFieldSchema.shape.path.safeParse(path).success)
      return {id, field: 'path', message: 'ai-agents.fieldInvalidPath'} as const;
  }
  return fieldRows.map(({name, path}) => ({name, path}));
}

export function StudioForm({initial, path, task, dismiss, saved}: {
  initial?: AgentStudio; path: string; task: ReturnType<typeof useTask>; dismiss: () => void; saved: () => void;
}) {
  const {t} = useText();
  const [rows, setRows] = useState<SecretRow[]>(() => (initial?.secrets ?? []).map((secret, id) => ({...secret, id})));
  const [execution, setExecution] = useState(initial?.execution ?? 'external');
  const [actionEnabled, setActionEnabled] = useState(Boolean(initial?.contextAction));
  const [contextUrl, setContextUrl] = useState(initial?.contextAction?.url ?? '');
  const [bearerSecret, setBearerSecret] = useState(initial?.contextAction?.bearerSecret ?? '');
  const [secretError, setSecretError] = useState<SecretError>();
  const [fieldRows, setFieldRows] = useState<ActionFieldRow[]>(() =>
    (initial?.contextAction?.fields ?? []).map((field, id) => ({...field, id})));
  const [fieldError, setFieldError] = useState<ActionFieldError>();
  const form = useRef<HTMLFormElement>(null);
  const nextRow = useRef(rows.length);
  const nextFocus = useRef<string | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const errorId = useId();
  const builtIn = execution === 'builtIn';
  const actionChanged = builtIn && actionEnabled &&
    (contextUrl !== initial?.contextAction?.url || bearerSecret !== initial?.contextAction?.bearerSecret);

  useLayoutEffect(() => {
    if (!nextFocus.current) return;
    if (nextFocus.current === 'add') addButton.current?.focus();
    else focus(nextFocus.current);
    nextFocus.current = null;
  }, [rows]);

  function focus(name: string) {
    const field = form.current?.elements.namedItem(name);
    if (field instanceof HTMLElement) field.focus();
  }

  function addSecret() {
    const id = nextRow.current++;
    nextFocus.current = secretName(id);
    setRows(current => [...current, {id, name: '', configured: false}]);
  }

  function setName(id: number, name: string) {
    setRows(current => current.map(row => {
      if (row.id !== id) return row;
      return {...row, name};
    }));
    if (secretError?.id === id && secretError.field === 'name') setSecretError(undefined);
  }

  function removeSecret(row: SecretRow) {
    setRows(current => current.filter(candidate => candidate.id !== row.id));
    if (row.name === bearerSecret) setBearerSecret('');
    if (secretError?.id === row.id) setSecretError(undefined);
    // Keep the keyboard in this section when its focused button is removed.
    nextFocus.current = 'add';
  }

  function invalid(error: SecretError) {
    setSecretError(error);
    focus(error.field === 'name' ? secretName(error.id) : secretValue(error.id));
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy) return;
    const fields = builtIn && actionEnabled ? validateActionFields(fieldRows) : [];
    if (!Array.isArray(fields)) {
      setFieldError(fields);
      focus(fields.field === 'name' ? actionFieldName(fields.id) : actionFieldPath(fields.id));
      return;
    }
    const data = new FormData(event.currentTarget);
    const secrets = [];
    const names = new Set<string>();
    for (const {id, name, configured} of rows) {
      if (!agentSecretNameSchema.safeParse(name).success)
        return invalid({id, field: 'name', message: 'ai-agents.secretInvalidName'});
      if (names.has(name)) return invalid({id, field: 'name', message: 'ai-agents.secretDuplicateName'});
      names.add(name);
      const field = data.get(secretValue(id));
      const value = typeof field === 'string' ? field : '';
      if (configured && !value && actionChanged && name === bearerSecret)
        return invalid({id, field: 'value', message: 'ai-agents.secretRebindValue'});
      if (configured && !value) secrets.push({name});
      else {
        if (value.length < 3 || value.length > agentSecretLimits.length)
          return invalid({id, field: 'value', message: 'ai-agents.secretInvalidValue'});
        secrets.push({name, value});
      }
    }
    const profile = {
      name: data.get('name'), description: data.get('description'), instructions: data.get('instructions'),
      enabled: data.get('enabled') === 'on', execution, secrets,
      contextAction: builtIn && actionEnabled ? {url: contextUrl, bearerSecret, fields} : null,
    };
    void task.run(async () => {
      if (initial) await send(path + '/' + initial.id, 'PATCH', agentProfileUpdateSchema, {...profile, version: initial.version});
      else await send(path, 'POST', agentProfileInputSchema, profile);
      saved();
    });
  }

  return <form ref={form} className="stack agent-form agent-studio-form" onSubmit={submit}>
    <Input label={t('ai-agents.name')} name="name" required maxLength={120} data-initial-focus autoFocus defaultValue={initial?.name}/>
    <Field label={t('ai-agents.description')}>
      <textarea name="description" rows={2} maxLength={1000} defaultValue={initial?.description}/>
    </Field>
    <Field label={t('ai-agents.instructions')} hint="ai-agents.instructionsHelp">
      <textarea name="instructions" rows={4} required maxLength={12000} defaultValue={initial?.instructions}/>
    </Field>
    <Field label={t('ai-agents.execution')}>
      <select value={execution} onChange={event => setExecution(event.target.value === 'builtIn' ? 'builtIn' : 'external')}>
        <option value="external">{t('ai-agents.executionExternal')}</option>
        <option value="builtIn">{t('ai-agents.executionBuiltIn')}</option>
      </select>
    </Field>
    <SecretInputs builtIn={builtIn} rows={rows} actionChanged={actionChanged} bearerSecret={bearerSecret}
      secretError={secretError} errorId={errorId} addButton={addButton} setName={setName} removeSecret={removeSecret}
      clearSecretError={()=>setSecretError(undefined)} addSecret={addSecret}/>
    {builtIn && <fieldset className="agent-credentials">
      <legend>{t('ai-agents.contextAction')}</legend>
      <label className="agent-checkbox">
        <input type="checkbox" checked={actionEnabled} onChange={event => setActionEnabled(event.target.checked)}/>
        {t('ai-agents.contextEnable')}
      </label>
      {actionEnabled && <>
        <Input label={t('ai-agents.contextUrl')} type="url" name="context-url" maxLength={2048} required
          value={contextUrl} onChange={event => setContextUrl(event.target.value)} hint="ai-agents.contextHelp"/>
        <Field label={t('ai-agents.contextSecret')}>
          <select required value={bearerSecret} onChange={event => setBearerSecret(event.target.value)}>
            <option value="">{t('ai-agents.contextSelectSecret')}</option>
            {[...new Set(rows.map(({name}) => name).filter(name => agentSecretNameSchema.safeParse(name).success))]
              .map(name => <option value={name} key={name}>{name}</option>)}
          </select>
        </Field>
        <fieldset className="agent-credentials">
          <legend>{t('ai-agents.contextFields')}</legend>
          <ActionFields rows={fieldRows} setRows={setFieldRows} error={fieldError} clearError={() => setFieldError(undefined)}/>
        </fieldset>
      </>}
    </fieldset>}
    <label className="agent-checkbox"><input type="checkbox" name="enabled" defaultChecked={initial?.enabled ?? true}/>
      {t('ai-agents.enabled')}
    </label>
    <Notice error={task.error}/>
    <div className="button-row agent-dialog-actions agent-studio-actions">
      <button className="btn" type="button" disabled={task.busy} onClick={dismiss}>{t('workspace.cancel')}</button>
      <button className="btn primary" type="submit" disabled={task.busy}>{t('ai-agents.save')}</button>
    </div>
  </form>;
}
