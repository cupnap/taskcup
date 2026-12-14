import { useEffect, useId, useRef, type ReactNode } from 'react';
import type { IssueConfigSchemeKind, IssueConfigType } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Badge, Field } from '../../ui/components';
import { Icon, type IconName } from '../../ui/icon';
import { issueConfigIcon, issueConfigIcons } from './icons';

export const catalogPath = '/admin/issue-config';
export const isScheme = (kind: string): kind is IssueConfigSchemeKind =>
  kind === 'type-schemes' || kind === 'priority-schemes';
export const memberKind = (kind: IssueConfigSchemeKind) => kind === 'type-schemes' ? 'types' : 'priorities';

export type ValueUsage = {issueCount: number; needsReplacement: boolean};
export type UsageByValue = Record<string, ValueUsage>;
export type CatalogueUsage = ValueUsage & {byEntry?: UsageByValue};

export type Member = {id: string; name: string; level?: IssueConfigType['level']};

export function CatalogIcon({icon, fallback}: {icon: string | null; fallback: IconName}) {
  return <span className="issue-config-icon"><Icon name={issueConfigIcon(icon, fallback)} /></span>;
}

export function IconPicker({value}: {value?: string | null}) {
  const {t} = useText();
  return <Field label={t('issue-config.icon')}>
    <select name="icon" defaultValue={value ?? ''}>
      <option value="">{t('issue-config.icon.auto')}</option>
      {value && !Object.hasOwn(issueConfigIcons, value) && <option value={value}>{t('issue-config.icon.custom')}</option>}
      {(Object.keys(issueConfigIcons) as (keyof typeof issueConfigIcons)[]).map(key =>
        <option key={key} value={key}>{t(`issue-config.icon.${key}`)}</option>)}
    </select>
  </Field>;
}

export function Dialog({title, close, busy, children}: {
  title: string; close: () => void; busy: boolean; children: ReactNode;
}) {
  const {t} = useText();
  const heading = useId();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    dialog?.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    return () => {
      dialog?.close();
      if (trigger?.isConnected) trigger.focus({preventScroll: true});
    };
  }, []);
  return <dialog className="issue-config-dialog" aria-labelledby={heading} ref={ref} onCancel={event => {
    event.preventDefault();
    event.stopPropagation();
    if (!busy) close();
  }}>
    <header>
      <h2 id={heading}>{title}</h2>
      <button className="icon-btn" type="button" aria-label={t('workspace.close')} onClick={close} disabled={busy}>
        <Icon name="close" />
      </button>
    </header>
    <div className="issue-config-dialog-body">{children}</div>
  </dialog>;
}

export function DefaultBadge() {
  const {t} = useText();
  return <Badge text={t('issue-config.default')} variant="live" />;
}

export function IssueUsageCount({count}: {count: number}) {
  const {t, number} = useText();
  return <p className="muted issue-config-usage">{t('issue-config.affectedIssues', {count: number(count)})}</p>;
}

export function removedInUse(before: readonly string[], after: readonly string[], usage?: UsageByValue) {
  return before.filter(id => !after.includes(id) && usage?.[id]?.needsReplacement);
}

export function ReplacementFields({before, after, members, usage, selected, change, disabled}: {
  before: readonly string[]; after: readonly string[]; members: readonly Member[]; usage?: UsageByValue;
  selected: Record<string, string>; change: (id: string, newId: string) => void; disabled?: boolean;
}) {
  const {t} = useText();
  const index = new Map(members.map(item => [item.id, item]));
  const filtered = removedInUse(before, after, usage);
  if (!filtered.length) return null;
  return <fieldset className="issue-config-replacements" disabled={disabled}>
    <legend>{t('issue-config.replacements')}</legend>
    {filtered.map(id => {
      const member = index.get(id);
      const choices = after.flatMap(newId => {
        const candidate = index.get(newId);
        return candidate && (!member?.level || candidate.level === member.level) ? [candidate] : [];
      });
      return <div className="issue-config-replacement" key={id}>
        <Field label={t('issue-config.replacement', {name: member?.name ?? t('issue-config.unloaded')})}
          hint={member?.level && !choices.length ? 'issue-config.replacementSameLevel' : undefined}>
          <select value={choices.some(choice => choice.id === selected[id]) ? selected[id] : ''}
            disabled={!choices.length} required onChange={event => change(id, event.target.value)}>
            <option value="" disabled>{t('issue-config.noChoice')}</option>
            {choices.map(choice => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
          </select>
        </Field>
        <IssueUsageCount count={usage?.[id]?.issueCount ?? 0} />
      </div>;
    })}
  </fieldset>;
}

export function replacementsFor(before: readonly string[], after: readonly string[], selected: Record<string, string>,
  usage?: UsageByValue,
) {
  return Object.fromEntries(removedInUse(before, after, usage).flatMap(id => {
    const replacement = selected[id];
    return replacement && after.includes(replacement) ? [[id, replacement]] : [];
  }));
}
