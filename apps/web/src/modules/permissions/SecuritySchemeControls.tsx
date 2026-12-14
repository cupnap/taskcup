import { useEffect, useRef, type ReactNode } from 'react';
import type { IssueSecurityMigration } from '@taskcup/shared';
import { command } from '../../client';
import { useText } from '../../i18n';
import { Field, Loading, Notice } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';
import { Dialog } from '../issue-config/controls';
import type { Named } from './controls';

export const securitySchemesPath = '/admin/issue-security-schemes';
export type Replacements = Record<string, string | null>;

const pollMigration = {
  interval: 600,
  until: (job: IssueSecurityMigration | undefined) => job?.state === 'completed' || job?.state === 'failed',
};
const migrationLabels = {
  queued: 'permissions.migrationQueued',
  running: 'permissions.migrationRunning',
  completed: 'permissions.migrationCompleted',
  failed: 'permissions.migrationFailed',
} as const;

export function SecurityMigrationProgress({migrationId, onComplete}: {
  migrationId: string;
  onComplete: () => void;
}) {
  const {t, number} = useText();
  const url = securitySchemesPath + '/migrations/' + migrationId;
  const progress = useResource<IssueSecurityMigration>(url, pollMigration);
  const task = useTask();
  const reported = useRef<string | undefined>(undefined);
  const state = progress.data?.state;
  useEffect(() => {
    if (state === 'completed' && reported.current !== migrationId) {
      reported.current = migrationId;
      onComplete();
    }
  }, [state, migrationId, onComplete]);
  return <aside className="security-scheme-status" aria-label={t('permissions.migrationHeading')}>
    {!progress.data && !progress.error && <Loading />}
    <Notice error={progress.error} />
    {progress.data && <div role="status">
      <strong>{t(migrationLabels[progress.data.state])}</strong>
      <p>{t('permissions.migrationProcessed', {count: number(progress.data.processed)})}</p>
    </div>}
    {state === 'failed' && <button type="button" className="btn" disabled={task.busy}
      onClick={() => void task.run(async () => {
        await command(url + '/retry');
        progress.refresh();
      })}>{t('permissions.migrationRetry')}</button>}
    <Notice error={task.error} />
  </aside>;
}

export function SecurityConfirm({
  title, close, busy, label, confirm, disabled, danger, children,
}: {
  title: string; close: () => void; busy: boolean; label: string; confirm: () => void;
  disabled?: boolean; danger?: boolean; children: ReactNode;
}) {
  const {t} = useText();
  return <Dialog title={title} close={close} busy={busy}>
    <form className="security-scheme-fields" onSubmit={event => {
      event.preventDefault();
      if (!busy && !disabled) confirm();
    }}>
      {children}
      <div className="button-row security-scheme-form-actions">
        <button type="button" className="btn" onClick={close} disabled={busy} data-initial-focus>{t('workspace.cancel')}</button>
        <button type="submit" className={'btn ' + (danger ? 'danger' : 'primary')} disabled={busy || disabled}>{label}</button>
      </div>
    </form>
  </Dialog>;
}

export function SecurityReplacementFields({
  sources, targets, selected, set, required, disabled,
}: {
  sources: readonly Named[];
  targets: readonly Named[];
  selected: Replacements;
  set: (value: Replacements) => void;
  required?: readonly string[];
  disabled?: boolean;
}) {
  const {t} = useText();
  if (!sources.length) return null;
  return <fieldset className="security-scheme-fieldset" disabled={disabled}>
    <legend>{t('permissions.replacementHeading')}</legend>
    <p className="muted security-scheme-mapping">{t('permissions.replacementHint')}</p>
    {sources.map(source => {
      const mustChoose = !required || required.includes(source.id);
      return <Field key={source.id} label={t('permissions.replacementLevel', {name: source.name})}>
        <select required={mustChoose} value={selected[source.id] === null ? 'none' : selected[source.id] ?? ''}
          onChange={event => {
            const next = event.target.value;
            const changes = {...selected};
            if (next) changes[source.id] = next === 'none' ? null : next;
            else delete changes[source.id];
            set(changes);
          }}>
          <option value="" disabled={mustChoose}>{t(mustChoose ? 'permissions.replacementChoose' : 'permissions.replacementLater')}</option>
          <option value="none">{t('permissions.noLevel')}</option>
          {targets.map(target => <option key={target.id} value={target.id}>{target.name}</option>)}
        </select>
      </Field>;
    })}
  </fieldset>;
}

export function newLevelId() {
  // randomUUID requires a secure browser context. Taskcup also runs on HTTP.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}
