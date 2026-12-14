import {useEffect, useId, useRef, useState, type FormEvent} from 'react';
import {worklogSeconds, type Issue, type Screen, type Worklog, type WorklogFields, type WorklogSettings} from '@taskcup/shared';
import {RequestError} from '../../client';
import {useText} from '../../i18n';
import {Avatar, Input, Loading, Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {issueFormText, patchIssue} from '../issues/api';
import {IssueDialog} from '../issues/common';
import {useKeyboardCommand} from '../keyboard/commands';
import {durationDraft, durationInput, issueTimeFields, useWorklogDuration, useWorklogSettings} from './presentation';
import {WorklogEditor} from './WorklogEditor';

const estimateFields = ['originalEstimate', 'remainingEstimate'] as const;

function useWorklogModal<T>() {
  const [mode, setMode] = useState<T>();
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (mode !== undefined || !restoreFocus.current) return;
    restoreFocus.current = false;
    trigger.current?.focus();
  }, [mode]);
  return {
    mode,
    open(value: T, button: HTMLButtonElement) {
      trigger.current = button;
      setMode(value);
    },
    close(returnToTrigger = true) {
      restoreFocus.current = returnToTrigger;
      setMode(undefined);
    },
  };
}

function Estimates({issue, settings, fields, close, refresh}: {
  issue: Issue; settings: WorklogSettings; fields: WorklogFields; close: () => void; refresh: () => void;
}) {
  const {t, locale} = useText();
  const task = useTask();
  const [initial] = useState(() => ({
    originalEstimate: durationDraft(fields.originalEstimate, locale), remainingEstimate: durationDraft(fields.remainingEstimate, locale),
  }));
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy) return;
    const form = new FormData(event.currentTarget);
    const dialog = event.currentTarget.closest('dialog');
    void task.run(async () => {
      const patch: Record<string, number | null> = {};
      for (const field of estimateFields) {
        const input = issueFormText(form, field).trim();
        if (input === initial[field]) continue;
        const value = input ? worklogSeconds(durationInput(input), settings) : null;
        if (input && value === null) throw new RequestError('INVALID_INPUT', 400);
        patch[field] = value;
      }
      if (Object.keys(patch).length) await patchIssue(issue.key, {extensions: patch});
      dialog?.close();
      close();
      refresh();
    });
  }
  return <IssueDialog title={t('worklog.editEstimates')} close={close}>
    <form className="worklog-dialog-form stack" onSubmit={submit}>
      {estimateFields.map((field, index) => <Input key={field} label={t(`worklog.${field}`)}
        name={field} hint={index === 0 ? 'worklog.estimateHint' : undefined} defaultValue={initial[field]} maxLength={120}
        data-initial-focus={index === 0 || undefined} />)}
      <Notice error={task.error} />
      <div className="button-row">
        <button type="button" className="btn" onClick={close}>{t('issues.cancel')}</button>
        <button type="submit" className="btn primary" disabled={task.busy}>{t('issues.save')}</button>
      </div>
    </form>
  </IssueDialog>;
}

export function TimeBar({original, remaining, spent, settings}: {
  original?: number | null; remaining?: number | null; spent?: number; settings?: WorklogSettings;
}) {
  const {t} = useText();
  const duration = useWorklogDuration(settings);
  const total = Math.max(1, (spent ?? 0) + (remaining ?? 0), original ?? 0);
  return <progress className="worklog-bar" max={total} value={spent ?? 0} aria-label={t('worklog.title')}
    aria-valuetext={t('worklog.progress', {original: duration(original), spent: duration(spent ?? 0), remaining: duration(remaining)})} />;
}

export function TimeTrackingPanel({issue, refresh, editScreen}: {issue: Issue; refresh: () => void; editScreen?: Screen | null}) {
  const {t, locale} = useText();
  const id = useId();
  const {data: settings, error} = useWorklogSettings();
  const modal = useWorklogModal<'estimate' | 'log'>();
  const fields = issueTimeFields(issue.extensions);
  const duration = useWorklogDuration(settings);
  const withChildren = fields.aggregateOriginalEstimate !== (fields.originalEstimate ?? undefined) ||
    fields.aggregateRemainingEstimate !== (fields.remainingEstimate ?? undefined) ||
    fields.aggregateTimeSpent !== fields.timeSpent;
  const editable = !issue.archived && settings?.enabled === true;
  const canEditEstimates = editable && !editScreen && issue.actions.includes('issue.edit');
  const canLog = editable && issue.actions.includes('worklog.add');
  const logButton = useRef<HTMLButtonElement>(null);
  function logWork() {
    if (logButton.current) modal.open('log', logButton.current);
  }
  useKeyboardCommand(canLog ? {id: 'log-work', label: t('worklog.log'), group: 'issue', run: logWork} : undefined);
  return <section className="worklog-panel issue-section" aria-labelledby={id}>
    <div className="worklog-panel-header">
      <h3 id={id}>{t('worklog.title')}</h3>
      {canEditEstimates &&
        <button type="button" className="text-btn" onClick={event => modal.open('estimate', event.currentTarget)}>{t('worklog.editEstimates')}</button>}
    </div>
    <Notice error={error} />
    {!settings && !error && <Loading />}
    {settings && <>
      <TimeBar original={fields.originalEstimate} remaining={fields.remainingEstimate} spent={fields.timeSpent} settings={settings} />
      <dl className="worklog-values">
        {(['originalEstimate', 'remainingEstimate', 'timeSpent'] as const).map(key => <div key={key}>
          <dt>{t(`worklog.${key}`)}</dt><dd>{duration(key === 'timeSpent' ? fields[key] ?? 0 : fields[key])}</dd>
        </div>)}
        {fields.workRatio !== undefined && <div>
          <dt>{t('worklog.workRatio')}</dt>
          <dd>{new Intl.NumberFormat(locale, {style: 'percent'}).format(fields.workRatio / 100)}</dd>
        </div>}
      </dl>
      {withChildren && <details className="worklog-subtasks">
        <summary>{t('worklog.withSubtasks')}</summary>
        <TimeBar original={fields.aggregateOriginalEstimate} remaining={fields.aggregateRemainingEstimate}
          spent={fields.aggregateTimeSpent} settings={settings} />
        <dl className="worklog-values">
          <div><dt>{t('worklog.originalEstimate')}</dt><dd>{duration(fields.aggregateOriginalEstimate)}</dd></div>
          <div><dt>{t('worklog.remainingEstimate')}</dt><dd>{duration(fields.aggregateRemainingEstimate)}</dd></div>
          <div><dt>{t('worklog.timeSpent')}</dt><dd>{duration(fields.aggregateTimeSpent)}</dd></div>
        </dl>
      </details>}
      {!settings.enabled && <small className="muted">{t('worklog.disabled')}</small>}
      {canLog && <button ref={logButton} type="button" className="btn issue-small-button"
        onClick={logWork}><Icon name="plus" />{t('worklog.log')}</button>}
      {canEditEstimates && modal.mode === 'estimate' && <Estimates issue={issue} settings={settings} fields={fields}
        close={modal.close} refresh={refresh} />}
      {editable && modal.mode === 'log' && <WorklogEditor issue={issue} mode="add" settings={settings}
        close={modal.close} saved={refresh} />}
    </>}
  </section>;
}

export function WorklogActivityAction({issue, settings, refresh}: {issue: Issue; settings?: WorklogSettings; refresh: () => void}) {
  const {t} = useText();
  const modal = useWorklogModal<'log'>();
  if (issue.archived || !issue.actions.includes('worklog.add') || !settings?.enabled) return null;
  return <div className="issue-actions">
    <button type="button" className="btn primary" onClick={event => modal.open('log', event.currentTarget)}><Icon name="plus" />{t('worklog.log')}</button>
    {modal.mode && <WorklogEditor issue={issue} mode="add" settings={settings} close={modal.close} saved={refresh} />}
  </div>;
}

export function WorklogActivityEntry({issue, entry, settings, refresh, afterRemove}: {
  issue: Issue; entry: Worklog; settings?: WorklogSettings; refresh: () => void; afterRemove: () => void;
}) {
  const {t, date} = useText();
  const duration = useWorklogDuration(settings);
  const modal = useWorklogModal<'edit' | 'delete'>();
  const writable = !issue.archived && settings?.enabled === true;
  const author=entry.externalAuthor?.name??entry.author.name;
  return <article className="issue-activity-item">
    <Avatar name={author} />
    <div>
      <header className="issue-activity-meta">
        <strong>{author}</strong>
        {entry.externalAuthor&&<span>{t(entry.externalAuthor.userId?'peer-sync.peerAuthor':'peer-sync.externalAuthor')}</span>}
        <span>{t('worklog.entrySummary', {time: duration(entry.seconds)})}</span>
        <time dateTime={entry.startedAt}>{date(entry.startedAt)}</time>
        {entry.visibility && <span className="worklog-lock" title={t('worklog.restricted')}>
          <Icon name="lock" />{t('worklog.restricted')}
        </span>}
      </header>
      {entry.comment && <p className="worklog-description">{entry.comment}</p>}
      {writable && <div className="issue-actions">
        {entry.canEdit && <button type="button" className="text-btn"
          onClick={event => modal.open('edit', event.currentTarget)}>{t('worklog.editEntry')}</button>}
        {entry.canDelete && <button type="button" className="text-btn issue-danger"
          onClick={event => modal.open('delete', event.currentTarget)}>{t('worklog.deleteEntry')}</button>}
      </div>}
      {writable && modal.mode && <WorklogEditor issue={issue} mode={modal.mode} entry={entry} settings={settings}
        close={modal.close} saved={() => {
          if (modal.mode === 'delete') afterRemove();
          else refresh();
        }} />}
    </div>
  </article>;
}
