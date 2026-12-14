import {
  epicColorSchema, epicNameSchema, epicStatusSchema, startDateSchema, childProgressSchema,
  type IssueSummary,
} from '@taskcup/shared';
import { useText } from '../../i18n';
import { linkHistoryValue } from '../links/history';
import { Icon } from '../../ui/icon';

export const epicStatusLabels = {
  todo: 'issue-extras.epicTodo',
  in_progress: 'issue-extras.epicInProgress',
  done: 'issue-extras.epicDone',
} as const;
export const epicColors = {
  '#6554c0': 'issue-extras.colorPurple',
  '#2060a8': 'issue-extras.colorBlue',
  '#147b81': 'issue-extras.colorTeal',
  '#21854f': 'issue-extras.colorGreen',
  '#9b6415': 'issue-extras.colorAmber',
  '#b04049': 'issue-extras.colorRed',
} as const;

export function isFlagged(issue: Pick<IssueSummary, 'extensions'>) {
  return issue.extensions?.flagged === true;
}
export function colorOf(issue: Pick<IssueSummary, 'extensions'>) {
  return epicColorSchema.safeParse(issue.extensions?.epicColor).data ?? null;
}
export function epicNameOf(issue: Pick<IssueSummary, 'extensions'>) {
  return epicNameSchema.safeParse(issue.extensions?.epicName).data ?? null;
}
export function EpicSwatch({value}: {value: string}) {
  return <span className="issue-extras-swatch" style={{backgroundColor: value}} aria-hidden="true" />;
}
export function FlagIndicator() {
  const {t} = useText();
  return <span className="issue-extras-flag" title={t('issue-extras.flagged')} role="img" aria-label={t('issue-extras.flagged')}><Icon name="flag" /></span>;
}
export function ChildProgress({issue}: {issue: IssueSummary}) {
  const {t, number} = useText();
  const progress = childProgressSchema.safeParse(issue.extensions?.childProgress).data;
  if (!progress) return null;
  const {done, total} = progress;
  const label = t('issue-extras.childProgress', {done: number(done), total: number(total)});
  return (
    <div className="issue-extras-progress">
      <progress value={done} max={total} aria-label={label} />
      <span aria-hidden="true">{label}</span>
    </div>
  );
}
export function useExtraHistoryValue() {
  const {t, dateOnly, lookup} = useText();
  return (field: string, raw: unknown) => {
    if ((field === 'peerSync' || field === 'peerSync.conflict') && typeof raw === 'string')
      return lookup('peer-sync.history.value.'+raw);
    if (field === 'flagged' && typeof raw === 'boolean') return t(raw ? 'issue-extras.flagged' : 'issue-extras.flagRemoved');
    if (field === 'epicStatus') {
      const status = epicStatusSchema.safeParse(raw).data;
      if (status) return t(epicStatusLabels[status]);
    }
    if (field === 'externalLink' || field === 'remoteLink') {
      const text = linkHistoryValue(t, raw);
      if (text !== undefined) return text;
    }
    if (field === 'entityProperty') {
      if (raw === 'created') return t('issue-extras.added');
      if (raw === 'updated') return t('issue-extras.modified');
      if (raw === 'deleted') return t('issue-extras.removed');
    }
    if (field === 'startDate') {
      const value = startDateSchema.safeParse(raw).data;
      if (value) return <time dateTime={value}>{dateOnly(value)}</time>;
    }
    return undefined;
  };
}
